/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GlobToolParams, GlobPath } from './glob.js';
import { GlobTool, sortFileEntries } from './glob.js';
import type { ToolResult } from './tools.js';
import { partListUnionToString } from '../core/llm-request.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { tildeifyPath } from '../utils/paths.js';
import { ToolErrorType } from './tool-error.js';
import * as glob from 'glob';
import type { Path as GlobResultPath } from 'glob';

// 【補足】このファイルの役割: glob ツール（glob.ts）の単体テスト。glob ツールはモデルがファイル名パターン
// （例: `**/*.ts`）でファイルを探すためのツールで、結果を更新日時の新しい順に並べて返す。検証する観点:
//  - パターン一致（大文字小文字無視、サブディレクトリ、特殊文字を含むパス）と並び順
//  - パラメータ検証（pattern 必須・空不可、path の型）
//  - .gitignore / .qwenignore の尊重、ワークスペース外パスの扱い
//  - 結果件数が多い場合のストリーム打ち切り（上限）と出力の切り詰め
//  - sortFileEntries（並べ替え関数）の単体動作
// 実ファイルは一時ディレクトリに作る。glob ライブラリは spy モードでモックし、必要なテストだけ
// globStream の戻り値を差し替える。

// 【補足】{ spy: true } は、本物の実装を保ったまま各関数を監視可能（vi.mocked で戻り値を差し替え可能）にする指定。
vi.mock('glob', { spy: true });

describe('GlobTool', () => {
  let tempRootDir: string; // This will be the rootDirectory for the GlobTool instance （GlobTool インスタンスのルートディレクトリになる）
  let globTool: GlobTool;
  const abortSignal = new AbortController().signal;

  // Mock config for testing
  // テスト用の Config モック（ignore 設定やワークスペース情報を一時ディレクトリに向ける）
  const mockConfig = {
    getFileService: () => new FileDiscoveryService(tempRootDir),
    getFileFilteringRespectGitIgnore: () => true,
    getFileFilteringOptions: () => ({
      respectGitIgnore: true,
      respectQwenIgnore: true,
    }),
    getTargetDir: () => tempRootDir,
    getWorkspaceContext: () => createMockWorkspaceContext(tempRootDir),
    getFileExclusions: () => ({
      getGlobExcludes: () => [],
    }),
    getTruncateToolOutputLines: () => 1000,
  } as unknown as Config;

  /** A GlobTool over `mockConfig` with some getters overridden. （mockConfig の一部のゲッターを上書きした GlobTool） */
  const toolWith = (overrides: Record<string, unknown>) =>
    new GlobTool({ ...mockConfig, ...overrides } as unknown as Config);
  const workspaceTool = (extraDirs: string[]) =>
    toolWith({
      getWorkspaceContext: () =>
        createMockWorkspaceContext(tempRootDir, extraDirs),
    });
  const run = (params: GlobToolParams, tool: GlobTool = globTool) =>
    tool.build(params).execute(abortSignal);
  /** Runs on a tool built now, so it sees ignore files the test just wrote. （今作ったツールで実行するので、テストが直前に書いた ignore ファイルが反映される） */
  const runFresh = (params: GlobToolParams) =>
    run(params, new GlobTool(mockConfig));
  const validate = (params: GlobToolParams) =>
    globTool.validateToolParams(params);
  /** Writes a file under the root; `rel` may contain `/`. （ルート配下にファイルを書く。`rel` には `/` を含めてよい） */
  const put = (rel: string, content = 'x') =>
    fs.writeFile(path.join(tempRootDir, rel), content);
  const mkdirp = (rel: string) =>
    fs.mkdir(path.join(tempRootDir, rel), { recursive: true });
  // 【補足】結果に「Found N file(s)」と、指定したファイルの絶対パスがすべて含まれることを検証するヘルパー。
  const expectFound = (
    result: ToolResult,
    count: number,
    ...rels: string[]
  ) => {
    expect(result.llmContent).toContain(`Found ${count} file(s)`);
    for (const rel of rels) {
      expect(result.llmContent).toContain(path.join(tempRootDir, rel));
    }
  };

  beforeEach(async () => {
    // Create a unique root directory for each test run
    // テストごとに専用のルートディレクトリを作る
    tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glob-tool-root-'));
    await put('.git', ''); // Fake git repo （偽の git リポジトリ。.gitignore を有効にするため）
    globTool = new GlobTool(mockConfig);

    // Top-level files; FileB.TXT and FileD.MD differ in case for testing
    // 最上位のファイル。FileB.TXT と FileD.MD は大文字小文字の違いをテストするため
    await put('fileA.txt', 'contentA');
    await put('FileB.TXT', 'contentB');
    await fs.mkdir(path.join(tempRootDir, 'sub'));
    await put('sub/fileC.md', 'contentC');
    await put('sub/FileD.MD', 'contentD');
    await fs.mkdir(path.join(tempRootDir, 'sub', 'deep'));
    await put('sub/deep/fileE.log', 'contentE');

    // Files for mtime sorting test, with a noticeable mtime difference
    // 更新日時ソートのテスト用ファイル。50ms 空けて、更新日時にはっきり差を付ける
    await put('older.sortme', 'older_content');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await put('newer.sortme', 'newer_content');

    // For type coercion testing
    // 型変換（数値っぽいディレクトリ名）のテスト用
    await fs.mkdir(path.join(tempRootDir, '123'));
  });

  afterEach(async () => {
    await fs.rm(tempRootDir, { recursive: true, force: true });
  });

  // 【補足】glob.globStream（非同期イテレータでファイルを 1 件ずつ返すストリーム）の戻り値を、
  // count 件の偽エントリを返すストリームに 1 回だけ差し替える。
  //  - getYielded(): 実際に何件まで読み出されたか（上限で打ち切られたかの確認用）
  //  - destroy: ストリームが途中で破棄されたかの確認用モック
  // async function* は非同期ジェネレーター（for await で 1 件ずつ値を取り出せる関数）。
  const mockGlobStreamResults = (
    prefix: string,
    count: number,
    extension = 'streamlimit',
  ) => {
    const baseMtimeMs = Date.now();
    let yielded = 0;

    async function* streamEntries() {
      for (let index = 0; index < count; index++) {
        yielded++;
        const fileNumber = index + 1;
        yield {
          fullpath: () =>
            path.join(tempRootDir, `${prefix}${fileNumber}.${extension}`),
          mtimeMs: baseMtimeMs + fileNumber,
        } as unknown as GlobResultPath;
      }
    }

    const iterator = streamEntries();
    const stream = {
      [Symbol.asyncIterator]: () => iterator,
      destroy: vi.fn(() => {
        void iterator.return?.();
      }),
    };

    vi.mocked(glob.globStream).mockReturnValueOnce(
      stream as unknown as ReturnType<typeof glob.globStream>,
    );

    return { getYielded: () => yielded, destroy: stream.destroy };
  };

  const mockTruncationGlobResults = (prefix: string, count: number) => {
    mockGlobStreamResults(prefix, count, 'trunctest');
  };

  // 【補足】execute(): 実際の検索結果の内容・件数・並び順・エラー処理を検証する。
  describe('execute', () => {
    it('should find files matching a simple pattern in the root', async () => {
      const result = await run({ pattern: '*.txt' });
      expectFound(result, 2, 'fileA.txt', 'FileB.TXT');
      expect(result.returnDisplay).toBe('Found 2 matching file(s)');
      expect(result.resultFilePaths).toHaveLength(2);
      for (const name of ['fileA.txt', 'FileB.TXT']) {
        expect(result.resultFilePaths).toContain(path.join(tempRootDir, name));
      }
    });

    it('should find files case-insensitively by default (pattern: *.TXT)', async () => {
      expectFound(await run({ pattern: '*.TXT' }), 2, 'fileA.txt', 'FileB.TXT');
    });

    it('should find files using a pattern that includes a subdirectory', async () => {
      const result = await run({ pattern: 'sub/*.md' });
      expectFound(result, 2, 'sub/fileC.md', 'sub/FileD.MD');
    });

    it('should find files in a specified relative path (relative to rootDir)', async () => {
      const result = await run({ pattern: '*.md', path: 'sub' });
      expectFound(result, 2, 'sub/fileC.md', 'sub/FileD.MD');
    });

    it('should find files using a deep globstar pattern (e.g., **/*.log)', async () => {
      expectFound(await run({ pattern: '**/*.log' }), 1, 'sub/deep/fileE.log');
    });

    it('should return "No files found" message when pattern matches nothing', async () => {
      const result = await run({ pattern: '*.nonexistent' });
      expect(result.llmContent).toContain(
        'No files found matching pattern "*.nonexistent"',
      );
      expect(result.returnDisplay).toBe('No files found');
    });

    it('should find files with special characters in the name', async () => {
      await put('file[1].txt', 'content');
      expectFound(await run({ pattern: 'file[1].txt' }), 1, 'file[1].txt');
    });

    it('should find files with special characters like [] and () in the path', async () => {
      const rel = 'src/app/[test]/(dashboard)/testing/components/code.tsx';
      await mkdirp(path.dirname(rel));
      await put(rel, 'content');

      expectFound(await run({ pattern: rel }), 1, rel);
    });

    it('should correctly sort files by modification time (newest first)', async () => {
      const result = await run({ pattern: '*.sortme' });
      const llmContent = partListUnionToString(result.llmContent);

      expect(llmContent).toContain('Found 2 file(s)');
      // Ensure llmContent is a string for TypeScript type checking
      // TypeScript の型チェック上、llmContent が文字列であることを確認しておく
      // 【補足】先頭 2 行（件数の見出し等）を除いた残りがファイル一覧。新しい newer.sortme が先頭に来るはず。
      expect(typeof llmContent).toBe('string');

      const filesListed = llmContent
        .trim()
        .split(/\r?\n/)
        .slice(2)
        .map((line) => line.trim())
        .filter(Boolean);

      expect(filesListed).toHaveLength(2);
      expect(path.resolve(filesListed[0])).toBe(
        path.resolve(tempRootDir, 'newer.sortme'),
      );
      expect(path.resolve(filesListed[1])).toBe(
        path.resolve(tempRootDir, 'older.sortme'),
      );
    });

    it('should find files even if workspace path casing differs from glob results (Windows/macOS)', async () => {
      // Only relevant for Windows and macOS
      // Windows と macOS（ファイル名の大文字小文字を区別しない OS）でのみ意味があるテスト
      if (process.platform !== 'win32' && process.platform !== 'darwin') {
        return;
      }

      let mismatchedRootDir = tempRootDir;

      if (process.platform === 'win32') {
        // Lower-case the drive letter, e.g. "C:\Users\..." -> "c:\Users\..."
        // ドライブ文字を小文字にする（例: "C:\Users\..." → "c:\Users\..."）
        const drive = path.parse(tempRootDir).root;
        if (!drive || !drive.match(/^[A-Z]:\\/)) {
          // Skip if we can't determine/manipulate the drive letter easily
          // ドライブ文字を簡単に特定・加工できなければスキップ
          return;
        }
        mismatchedRootDir =
          drive.toLowerCase() + tempRootDir.substring(drive.length);
      } else {
        // macOS: change the casing of the path
        // macOS: パスの大文字小文字を変える
        mismatchedRootDir =
          tempRootDir === tempRootDir.toLowerCase()
            ? tempRootDir.toUpperCase()
            : tempRootDir.toLowerCase();
      }

      const mismatchedGlobTool = toolWith({
        getTargetDir: () => mismatchedRootDir,
        getWorkspaceContext: () =>
          createMockWorkspaceContext(mismatchedRootDir),
      });
      const result = await run({ pattern: '*.txt' }, mismatchedGlobTool);

      expect(result.llmContent).toContain('Found 2 file(s)');
    });

    it('should allow path outside workspace (external path support)', async () => {
      // Shared /tmp made this walk time out on loaded runners — keep this
      // dir dedicated. Seed a real file: with an EMPTY dir the assertions
      // below were vacuous — any outcome, including "found nothing at
      // all", passed them.
      //
      // 日本語
      // 共有の /tmp を走査すると負荷の高い CI ランナーでタイムアウトしたので、専用ディレクトリを使う。
      // 実ファイルも 1 つ置く: 空のディレクトリだと以下の検証は無意味で、「何も見つからない」を含む
      // どんな結果でも通ってしまっていた。
      const outside = await fs.mkdtemp(
        path.join(os.tmpdir(), 'glob-external-'),
      );
      await fs.writeFile(path.join(outside, 'external.txt'), 'x');
      try {
        // External path is now allowed - it should not return a workspace error
        // ワークスペース外のパスも現在は許可されている。ワークスペース外エラーを返してはいけない
        const result = await run({ pattern: '*.txt', path: outside });
        expect(result.error).toBeUndefined();
        expect(result.returnDisplay).not.toContain(
          'Path is not within workspace',
        );
        // The glob really walked the external path: the seeded file comes
        // back (a regression to "nothing found" now fails, not passes).
        // Count AND identity: a walk redirected to any OTHER single *.txt
        // satisfies the count alone.
        //
        // 日本語
        // glob が本当に外部パスを走査したこと: 置いたファイルが返ってくる（「何も見つからない」への回帰は失敗になる）。
        // 件数とファイルの同一性の両方を確認する。件数だけだと、別の場所の *.txt 1 件に走査がずれても通ってしまう。
        expect(result.llmContent).toContain('Found 1 file(s)');
        expect(result.llmContent).toContain(path.join(outside, 'external.txt'));
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });

    // 【補足】ストリームの読み出しで例外が起きた場合、ツールはクラッシュせず GLOB_EXECUTION_ERROR を返す。
    it('should return a GLOB_EXECUTION_ERROR on glob failure', async () => {
      vi.mocked(glob.globStream).mockReturnValueOnce({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw new Error('Glob failed');
          },
        }),
      } as unknown as ReturnType<typeof glob.globStream>);
      const result = await run({ pattern: '*.txt' });
      expect(result.error?.type).toBe(ToolErrorType.GLOB_EXECUTION_ERROR);
      expect(result.llmContent).toContain(
        'Error during glob search operation: Glob failed',
      );
    });
  });

  // 【補足】validateToolParams(): JSON スキーマ検証と独自検証（空パターン禁止など）のエラーメッセージを検証する。
  describe('validateToolParams', () => {
    it('should return null for valid parameters (pattern only)', () => {
      expect(validate({ pattern: '*.js' })).toBeNull();
    });

    it('should return null for valid parameters (pattern and path)', () => {
      expect(validate({ pattern: '*.js', path: 'sub' })).toBeNull();
    });

    it('should return error if pattern is missing (schema validation)', () => {
      const params = { path: '.' };
      // @ts-expect-error - We're intentionally creating invalid params for testing
      expect(validate(params)).toBe(
        `params must have required property 'pattern'`,
      );
    });

    it('should return error if pattern is an empty string', () => {
      expect(validate({ pattern: '' })).toContain(
        "The 'pattern' parameter cannot be empty.",
      );
    });

    it('should return error if pattern is only whitespace', () => {
      expect(validate({ pattern: '   ' })).toContain(
        "The 'pattern' parameter cannot be empty.",
      );
    });

    it('should return error if path is provided but is not a string', () => {
      const params = {
        pattern: '*.ts',
        path: {},
      } as unknown as GlobToolParams; // Force incorrect type (object, not coercible) （誤った型を強制。文字列に変換できないオブジェクト）
      expect(validate(params)).toBe('params/path must be string');
    });

    // 【補足】【注意: 実装との差異】テスト名は「エラーを返すべき」だが、ワークスペース外パスが許可されるようになった
    // ため、実際には null（エラーなし）を期待している。名前が古い仕様のまま残っている。
    it("should return error if search path resolves outside the tool's root directory", () => {
      // A tool with a deeper root, and a path that climbs far above it
      // ルートを一段深くしたツールと、そのはるか上までさかのぼるパス
      tempRootDir = path.join(tempRootDir, 'sub');
      const specificGlobTool = new GlobTool(mockConfig);
      const paramsOutside: GlobToolParams = {
        pattern: '*.txt',
        path: '../../../../../../../../../../tmp', // Definitely outside （確実にルートの外）
      };
      // External paths are now allowed (permission handled at runtime)
      // ワークスペース外のパスも現在は許可（権限確認は実行時に行う）
      expect(specificGlobTool.validateToolParams(paramsOutside)).toBeNull();
    });

    it('should return error if specified search path does not exist', async () => {
      expect(
        validate({
          pattern: '*.txt',
          path: 'nonexistent_subdir',
        }),
      ).toContain('Path does not exist');
    });

    it('should return error if specified search path is a file, not a directory', async () => {
      expect(validate({ pattern: '*.txt', path: 'fileA.txt' })).toContain(
        'Path is not a directory',
      );
    });

    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped path',
      async () => {
        // Create a directory with a space so the unescaped path exists
        // エスケープを外したパスが実在するよう、空白を含むディレクトリを作る
        // 【補足】モデルがシェル風に `sub\ dir` と書いても、検証時に `sub dir` へ直すことを確認する。
        const dirWithSpace = path.join(tempRootDir, 'sub dir');
        await fs.mkdir(dirWithSpace);
        const params: GlobToolParams = {
          pattern: '*.ts',
          path: path.join(tempRootDir, 'sub\\ dir'),
        };
        expect(validate(params)).toBeNull();
        // Path should be normalized in place
        // params.path がその場で正規化（書き換え）されているはず
        expect(params.path).toBe(dirWithSpace);
      },
    );
  });

  // 【補足】ワークスペース境界: 以前はワークスペース外を検証で拒否していたが、現在は許可し、権限確認は実行時に行う。
  describe('workspace boundary validation', () => {
    it('should validate search paths are within workspace boundaries', () => {
      const validPath = { pattern: '*.ts', path: 'sub' };
      const invalidPath = { pattern: '*.ts', path: '../..' };

      expect(validate(validPath)).toBeNull();
      // External paths are now allowed (permission handled at runtime)
      // ワークスペース外のパスも現在は許可（権限確認は実行時に行う）
      expect(validate(invalidPath)).toBeNull();
    });

    it('should work with paths in workspace subdirectories', async () => {
      const result = await run({ pattern: '*.md', path: 'sub' });

      expect(result.llmContent).toContain('Found 2 file(s)');
      expect(result.llmContent).toContain('fileC.md');
      expect(result.llmContent).toContain('FileD.MD');
    });
  });

  // 【補足】複数ディレクトリのワークスペース（--include-directories 等で追加したディレクトリ）での検索。
  describe('multi-directory workspace', () => {
    /** A second workspace dir holding a fake git repo plus `files`. （偽の git リポジトリと `files` を持つ 2 つ目のワークスペースディレクトリを作る） */
    const makeSecondDir = async (files: Record<string, string> = {}) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glob-tool-second-'));
      await fs.writeFile(path.join(dir, '.git'), '');
      for (const [name, content] of Object.entries(files)) {
        await fs.writeFile(path.join(dir, name), content);
      }
      return dir;
    };

    it('should search across all workspace directories when no path is specified', async () => {
      const secondDir = await makeSecondDir({
        'extra.txt': 'extra content',
        'bonus.txt': 'bonus content',
      });

      const result = await run(
        { pattern: '*.txt' },
        workspaceTool([secondDir]),
      );

      // Should find files from both directories
      // 両方のディレクトリのファイルが見つかるはず
      expect(result.llmContent).toContain(path.join(tempRootDir, 'fileA.txt'));
      expect(result.llmContent).toContain(path.join(secondDir, 'extra.txt'));
      expect(result.llmContent).toContain(path.join(secondDir, 'bonus.txt'));
      expect(result.llmContent).toContain('across 2 workspace directories');

      await fs.rm(secondDir, { recursive: true, force: true });
    });

    it('should deduplicate entries across overlapping directories', async () => {
      // The same directory twice: still only 2 txt files (fileA.txt,
      // FileB.TXT), not doubled
      // 同じディレクトリを 2 回指定しても txt は 2 件（fileA.txt, FileB.TXT）のままで、二重に数えない
      const result = await run(
        { pattern: '*.txt' },
        workspaceTool([tempRootDir]),
      );
      expect(result.llmContent).toContain('Found 2 file(s)');
    });

    // 【補足】1 つ目のディレクトリで収集上限（約 1 万件）に達したら、2 つ目以降のディレクトリは走査しない
    // （globStream の呼び出しが 1 回だけ）。巨大なワークスペースで延々と走査し続けないため。
    it('should not scan later workspace directories after hitting the collection limit', async () => {
      const secondDir = await makeSecondDir();
      const globStreamCallsBefore = vi.mocked(glob.globStream).mock.calls
        .length;
      const stream = mockGlobStreamResults('limit', 10_005);
      const multiDirTool = workspaceTool([secondDir]);

      try {
        const result = await run({ pattern: '*.streamlimit' }, multiDirTool);
        const llmContent = partListUnionToString(result.llmContent);

        expect(vi.mocked(glob.globStream).mock.calls.length).toBe(
          globStreamCallsBefore + 1,
        );
        expect(stream.getYielded()).toBeLessThan(10_005);
        expect(llmContent).toContain('Found at least');
        expect(llmContent).toContain('Narrow the pattern or path');
      } finally {
        await fs.rm(secondDir, { recursive: true, force: true });
      }
    });

    it('should use single directory description when only one workspace dir', async () => {
      const result = await run({ pattern: '*.txt' });

      expect(result.llmContent).toContain('in the workspace directory');
      expect(result.llmContent).not.toContain('across');
    });

    it('should search only the specified path when path is provided (ignoring multi-dir)', async () => {
      const secondDir = await makeSecondDir({ 'other.txt': 'other' });

      const result = await run(
        { pattern: '*.txt', path: 'sub' },
        workspaceTool([secondDir]),
      );

      // Should NOT find files from secondDir
      // secondDir のファイルは見つからないはず（path 指定時はそのパスだけを検索）
      expect(result.llmContent).not.toContain('other.txt');

      await fs.rm(secondDir, { recursive: true, force: true });
    });
  });

  // 【補足】ignore ファイル（.gitignore / .qwenignore / .agentignore / .aiignore / カスタム）の扱い。
  // 除外対象はモデルに見せないことで、不要なファイル（依存ライブラリ等）や秘匿したいファイルを結果から外す。
  describe('ignore file handling', () => {
    /** Writes node_modules/pkg/dep.keep (gitignored) and app/main.keep. （gitignore 対象の node_modules/pkg/dep.keep と、app/main.keep を書く） */
    const writeNodeModulesTree = async () => {
      await put('.gitignore', 'node_modules/\n');
      await mkdirp('node_modules/pkg');
      await put('node_modules/pkg/dep.keep');
      await mkdirp('app');
      await put('app/main.keep');
    };

    it('should respect .gitignore files by default', async () => {
      await put('.gitignore', '*.ignored.txt');
      await put('a.ignored.txt', 'ignored content');
      await put('b.notignored.txt', 'not ignored content');

      const result = await run({ pattern: '*.txt' });

      expect(result.llmContent).toContain('Found 3 file(s)'); // fileA.txt, FileB.TXT, b.notignored.txt （この 3 件）
      expect(result.llmContent).not.toContain('a.ignored.txt');
    });

    it('should respect .qwenignore files by default', async () => {
      await put('.qwenignore', '*.qwenignored.txt');
      await put('a.qwenignored.txt', 'ignored content');
      await put('b.notignored.txt', 'not ignored content');

      // Recreate the tool to pick up the new .qwenignore file
      // 新しい .qwenignore を読み込ませるためツールを作り直す
      globTool = new GlobTool(mockConfig);

      const result = await run({ pattern: '*.txt' });

      expect(result.llmContent).toContain('Found 3 file(s)'); // fileA.txt, FileB.TXT, b.notignored.txt （この 3 件）
      expect(result.llmContent).not.toContain('a.qwenignored.txt');
    });

    it('should respect .agentignore and .aiignore files by default', async () => {
      await put('.agentignore', '*.agentignored.txt');
      await put('.aiignore', '*.aiignored.txt');
      await put('a.agentignored.txt', 'ignored content');
      await put('b.aiignored.txt', 'ignored content');
      await put('c.notignored.txt', 'not ignored content');

      const result = await run({ pattern: '*.txt' });

      expect(result.llmContent).toContain('c.notignored.txt');
      expect(result.llmContent).not.toContain('a.agentignored.txt');
      expect(result.llmContent).not.toContain('b.aiignored.txt');
    });

    // 【補足】customIgnoreFiles で .cursorignore を指定した場合、それが効き、指定していない .agentignore は効かない。
    it('should respect configured custom qwen ignore files', async () => {
      await put('.cursorignore', '*.cursorignored.txt');
      await put('.agentignore', '*.agentignored.txt');
      await put('a.cursorignored.txt', 'ignored content');
      await put('b.agentignored.txt', 'not ignored by this config');
      await put('c.notignored.txt', 'not ignored content');

      const customGlobTool = toolWith({
        getFileService: () =>
          new FileDiscoveryService(tempRootDir, ['.cursorignore']),
        getFileFilteringOptions: () => ({
          respectGitIgnore: true,
          respectQwenIgnore: true,
          customIgnoreFiles: ['.cursorignore'],
        }),
      });

      const result = await run({ pattern: '*.txt' }, customGlobTool);

      expect(result.llmContent).toContain('b.agentignored.txt');
      expect(result.llmContent).toContain('c.notignored.txt');
      expect(result.llmContent).not.toContain('a.cursorignored.txt');
    });

    it('should respect .gitignore when searching a subdirectory (path option)', async () => {
      // Regression fix: relativePaths must be computed relative to
      // projectRoot, not searchDir, so that gitignore rules rooted at
      // projectRoot are evaluated against the correct paths.
      //
      // 日本語
      // 回帰の修正: 相対パス（relativePaths）は検索ディレクトリ searchDir ではなくプロジェクトルート projectRoot
      // からの相対で計算しなければならない。そうしないと、プロジェクトルート基準の gitignore ルールが
      // 誤ったパスに対して評価されてしまう。
      await put('.gitignore', '*.secret');
      await put('sub/visible.txt', 'ok');
      await put('sub/hidden.secret', 'should be ignored');

      const result = await runFresh({ pattern: '*', path: 'sub' });

      expect(result.llmContent).toContain('visible.txt');
      expect(result.llmContent).not.toContain('hidden.secret');
    });

    it('should respect .qwenignore when searching a subdirectory (path option)', async () => {
      await put('.qwenignore', '*.secret');
      await put('sub/visible.txt', 'ok');
      await put('sub/hidden.secret', 'should be ignored');

      // Recreate to pick up .qwenignore
      // .qwenignore を反映させるため作り直す（runFresh は新しいツールで実行する）
      const result = await runFresh({ pattern: '*', path: 'sub' });

      expect(result.llmContent).toContain('visible.txt');
      expect(result.llmContent).not.toContain('hidden.secret');
    });

    it('does not over-ignore nested dirs for a root-anchored gitignore pattern', async () => {
      // Regression: `/dist` is anchored to the repo root and must NOT exclude
      // a nested `src/dist`. Traversal pruning delegates to the real gitignore
      // logic, so anchoring is preserved (a lossy `/dist` -> `**/dist/**`
      // conversion would wrongly prune src/dist while walking).
      //
      // 日本語
      // 回帰防止: `/dist` はリポジトリルートに固定（anchor）されたパターンなので、入れ子の `src/dist` を除外してはいけない。
      // 走査中の枝刈り（pruning）は本物の gitignore 判定ロジックに委ねているので、固定の意味が保たれる
      // （`/dist` を `**/dist/**` に変換するような情報を落とす変換だと、走査中に src/dist まで誤って刈ってしまう）。
      await put('.gitignore', '/dist\n');
      await mkdirp('dist');
      await put('dist/root.keep');
      await mkdirp('src/dist');
      await put('src/dist/nested.keep');

      const result = await runFresh({ pattern: '**/*.keep' });

      expect(result.llmContent).toContain('nested.keep');
      expect(result.llmContent).not.toContain('root.keep');
    });

    // 【補足】gitignore 対象のディレクトリ（node_modules 等）は、結果から除くだけでなく走査自体を省略する（性能のため）。
    it('prunes a gitignored directory (e.g. node_modules) during traversal', async () => {
      await writeNodeModulesTree();

      const result = await runFresh({ pattern: '**/*.keep' });

      expect(result.llmContent).toContain('main.keep');
      expect(result.llmContent).not.toContain('dep.keep');
    });

    // 【補足】枝刈りの仕組みとして、glob ライブラリの ignore オプションに ignored（このパスを除外するか）と
    // childrenIgnored（この配下を丸ごと走査しないか）の 2 つのコールバック関数を渡していることを確認する。
    it('passes ignore callbacks to glob for traversal pruning', async () => {
      await put('.gitignore', 'node_modules/\n');
      await mkdirp('node_modules');

      vi.mocked(glob.globStream).mockClear();

      await runFresh({ pattern: '**/*.keep' });

      const lastCall = vi.mocked(glob.globStream).mock.calls.at(-1);
      const globOptions = lastCall?.[1] as
        | { ignore?: { ignored?: unknown; childrenIgnored?: unknown } }
        | undefined;
      expect(globOptions?.ignore).toBeDefined();
      expect(globOptions?.ignore?.ignored).toBeTypeOf('function');
      expect(globOptions?.ignore?.childrenIgnored).toBeTypeOf('function');
    });

    it('does not prune during traversal when respectGitIgnore is false', async () => {
      await writeNodeModulesTree();

      const noGitIgnoreTool = toolWith({
        getFileFilteringOptions: () => ({
          respectGitIgnore: false,
          respectQwenIgnore: true,
        }),
      });
      const result = await run({ pattern: '**/*.keep' }, noGitIgnoreTool);

      // gitignore disabled → the gitignored dir is not pruned; its file appears.
      // gitignore が無効なら、対象ディレクトリは刈られず、その中のファイルも結果に出る。
      expect(result.llmContent).toContain('dep.keep');
      expect(result.llmContent).toContain('main.keep');
    });

    it('does not prune entries outside the project root during traversal', async () => {
      // Root gitignores *.log; an external search dir containing a matching
      // file must NOT be pruned — ignore rules only apply within the root.
      // ルートの gitignore は *.log を除外するが、ルート外の検索ディレクトリ内の一致ファイルは刈ってはいけない。
      // ignore ルールはルートの内側にだけ適用される。
      await put('.gitignore', '*.log\n');
      const externalDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'glob-external-'),
      );
      try {
        await fs.writeFile(path.join(externalDir, 'outside.log'), 'x');

        const result = await runFresh({ pattern: '*.log', path: externalDir });

        expect(result.llmContent).toContain('outside.log');
      } finally {
        await fs.rm(externalDir, { recursive: true, force: true });
      }
    });

    it('honors gitignore negation re-inclusion during traversal', async () => {
      // `!build/keep.keep` re-includes a file under an otherwise-ignored path.
      // Dropping negations (as a pattern conversion must) would wrongly prune
      // it; delegating to the real ignore logic preserves re-inclusion.
      //
      // 日本語
      // `!build/keep.keep` は、本来除外されるパス配下のファイルを再び含める（否定パターン）。
      // glob パターンへ変換する方式では否定を落とすしかなく、このファイルを誤って刈ってしまう。
      // 本物の ignore 判定に委ねることで、再包含が正しく保たれる。
      await put('.gitignore', 'build/**\n!build/keep.keep\n');
      await mkdirp('build');
      await put('build/keep.keep');
      await put('build/skip.keep');

      const result = await runFresh({ pattern: '**/*.keep' });

      expect(result.llmContent).toContain('keep.keep');
      expect(result.llmContent).not.toContain('skip.keep');
    });
  });

  // 【補足】件数が多い場合の扱い。2 段階ある:
  //  1. 走査上限（約 1 万件）: それ以上はストリームを破棄して読むのをやめ、「Found at least（少なくとも）」と伝える
  //  2. 表示上限（100 件）: 総数は報告しつつ、一覧は 100 件に切り詰めて「[N files truncated]」と付ける
  // どちらもモデルのコンテキストを大量のファイル一覧で埋めないための対策。
  describe('file count truncation', () => {
    it('stops collecting glob results at a bounded scan limit', async () => {
      const totalResults = 10_005;
      const stream = mockGlobStreamResults('limit', totalResults);

      const result = await run({ pattern: '*.streamlimit' });
      const llmContent = partListUnionToString(result.llmContent);

      expect(stream.getYielded()).toBeLessThan(totalResults);
      expect(stream.destroy).toHaveBeenCalled();
      expect(llmContent).toContain('Found at least');
      expect(llmContent).toContain('Narrow the pattern or path');
      expect(result.returnDisplay).toContain('(truncated)');
    });

    it('should truncate results when more than 100 files are found', async () => {
      mockTruncationGlobResults('file', 150);

      const result = await run({ pattern: '*.trunctest' });
      const llmContent = partListUnionToString(result.llmContent);

      // Reports all 150 files found, with a truncation notice
      // 150 件すべてが見つかったことを、切り詰めの注記付きで報告する
      expect(llmContent).toContain('Found 150 file(s)');
      expect(llmContent).toContain('[50 files truncated] ...');

      // Only 100 .trunctest files are listed
      // 一覧に載るのは 100 件だけ
      const fileMatches = llmContent.match(/file\d+\.trunctest/g);
      expect(fileMatches).toBeDefined();
      expect(fileMatches?.length).toBe(100);

      expect(result.returnDisplay).toBe(
        'Found 150 matching file(s) (truncated)',
      );
    });

    it('should not truncate when exactly 100 files are found', async () => {
      mockTruncationGlobResults('exact', 100);

      const result = await run({ pattern: '*.trunctest' });

      expect(result.llmContent).toContain('Found 100 file(s)');
      expect(result.llmContent).not.toContain('truncated');
      // Should show all 100 files
      // ちょうど 100 件なら全件表示する（境界値の確認）
      expect(result.llmContent).toContain('exact1.trunctest');
      expect(result.llmContent).toContain('exact100.trunctest');
      expect(result.returnDisplay).toBe('Found 100 matching file(s)');
    });

    it('should not truncate when fewer than 100 files are found', async () => {
      mockTruncationGlobResults('small', 50);

      const result = await run({ pattern: '*.trunctest' });

      expect(result.llmContent).toContain('Found 50 file(s)');
      expect(result.llmContent).not.toContain('truncated');
      expect(result.returnDisplay).toBe('Found 50 matching file(s)');
    });

    it('should use correct singular/plural in truncation message for 1 file truncated', async () => {
      mockTruncationGlobResults('singular', 101);

      const result = await run({ pattern: '*.trunctest' });

      // Should use singular "file" for 1 truncated file
      // 切り詰めが 1 件なら単数形 "file" を使う
      expect(result.llmContent).toContain('[1 file truncated] ...');
      expect(result.llmContent).not.toContain('[1 files truncated]');
    });

    it('should use correct plural in truncation message for multiple files truncated', async () => {
      mockTruncationGlobResults('plural', 105);

      const result = await run({ pattern: '*.trunctest' });

      // Should use plural "files" for multiple truncated files
      // 複数件なら複数形 "files" を使う
      expect(result.llmContent).toContain('[5 files truncated] ...');
    });
  });

  // 【補足】containmentRoot（封じ込めルート）オプション: 指定すると、検索がこのディレクトリの外へ出ない。
  // createManagedToolSet（管理されたツールセット。外部に公開するサンドボックス的な用途）で使われる。
  // 準備: session/ をルートとし、隣の web/secret.txt（外部の秘密）と、session/peek → ../web のリンクを置く。
  // `[.][.]`（文字クラスで書いた ..）や `\.\.`、ブレース展開、リンク経由など、あらゆる書き方で外へ出られないことを確認する。
  describe('containmentRoot', () => {
    let session: string;

    beforeEach(async () => {
      await mkdirp('session/src');
      await mkdirp('web');
      await put('session/src/index.ts');
      await put('web/secret.txt', 'sibling');
      await fs.symlink(
        path.join('..', 'web'),
        path.join(tempRootDir, 'session/peek'),
      );
      session = path.join(tempRootDir, 'session');
    });

    const contained = () =>
      new GlobTool(mockConfig, { containmentRoot: session });

    it.each([
      '[.][.]/web/secret.txt',
      '\\.\\./web/*',
      '{.,..}/**/*',
      'peek/**/*',
      '{**/*.ts,peek/*}',
    ])('never walks or reports outside the root: %s', async (pattern) => {
      const result = await run({ pattern, path: session }, contained());
      // The no-match message quotes the caller's own pattern back, so a leak
      // has to be judged by the paths a walk would have reported — matching on
      // the pattern's spelling of them fails on the pattern itself.
      //
      // 日本語
      // 「見つからない」メッセージには呼び出し側のパターンがそのまま引用されるので、漏えいの判定は
      // 走査で報告されたはずの絶対パスで行う必要がある。パターン内の表記で照合すると、パターン自体に一致して誤判定になる。
      const reported = String(result.llmContent);
      expect(reported).not.toContain(path.join(tempRootDir, 'web'));
      expect(reported).not.toContain(path.join(session, 'peek', 'secret.txt'));
    });

    // 【補足】ルート外のファイルが存在してもしなくても同じ応答（No files found）を返す。
    // 応答が違うと、それ自体が外部ファイルの存在を探る手段（情報漏えい）になるため。
    it('answers an existing and a missing outside file alike', async () => {
      const existing = await run(
        { pattern: '[.][.]/web/secret.txt', path: session },
        contained(),
      );
      const missing = await run(
        { pattern: '[.][.]/web/nope.txt', path: session },
        contained(),
      );
      expect(existing.returnDisplay).toBe('No files found');
      expect(missing.returnDisplay).toBe('No files found');
    });

    it('still finds and lists what is inside the root', async () => {
      const result = await run({ pattern: '**/*', path: session }, contained());
      expect(result.llmContent).toContain(
        path.join(session, 'src', 'index.ts'),
      );
      // A merely listed outward symlink keeps its in-root name.
      // 外を指すリンクでも、一覧に名前が出るだけならルート内の名前（session/peek）のまま表示してよい（中身はたどらない）。
      expect(result.llmContent).toContain(path.join(session, 'peek'));
    });

    // 【補足】ルート自体がシンボリックリンク（別名 alias）でも、path 指定の有無に関わらず中のファイルを見つけられる。
    it.each([false, true])(
      'finds files with a symlinked root (explicit path: %s)',
      async (explicitPath) => {
        const realSession = await fs.realpath(session);
        const alias = path.join(tempRootDir, 'session-alias');
        await fs.symlink(realSession, alias, 'junction');
        const tool = new GlobTool(
          {
            ...mockConfig,
            getTargetDir: () => alias,
            getWorkspaceContext: () => createMockWorkspaceContext(realSession),
            getFileService: () => new FileDiscoveryService(alias),
          } as unknown as Config,
          { containmentRoot: alias },
        );
        const result = await run(
          { pattern: '**/*.ts', ...(explicitPath ? { path: alias } : {}) },
          tool,
        );
        expect(result.error).toBeUndefined();
        expect(
          await Promise.all(
            (result.collectedFilePaths ?? []).map((file) => fs.realpath(file)),
          ),
        ).toEqual([path.join(realSession, 'src/index.ts')]);
      },
    );

    // 【補足】ルート内を指すリンク（session/link → session/deep/real）を検索起点にした場合、`[.][.]` で上にたどっても
    // 行き先がルート内なら正しく一致させ、報告するパスも「リンクを解決した実際の位置」（例: deep/x.ts）にする。
    // 文字列上の親（session/x.ts、おとり decoy）と取り違えないことを、内容の読み取りで確認する。
    // ルート自体がリンクの場合（linkedRoot=true）も同様に動くこと。
    it.each([false, true])(
      'reports the matched files when climbing an inward link (linked root: %s)',
      async (linkedRoot) => {
        await mkdirp('session/deep/real');
        await put('session/deep/x.ts', 'matched');
        await put('session/x.ts', 'decoy');
        await put('session/b.md', 'two-level match');
        await put('session/deep/real/inside.ts', 'descendant');
        await fs.symlink(
          path.join(session, 'deep/real'),
          path.join(session, 'link'),
          'junction',
        );
        const realSession = await fs.realpath(session);
        const root = linkedRoot
          ? path.join(tempRootDir, 'session-alias')
          : session;
        if (linkedRoot) await fs.symlink(realSession, root, 'junction');
        const tool = new GlobTool(
          {
            ...mockConfig,
            getTargetDir: () => root,
            getWorkspaceContext: () => createMockWorkspaceContext(realSession),
            getFileService: () => new FileDiscoveryService(root),
          } as unknown as Config,
          { containmentRoot: root },
        );
        for (const [pattern, relative, content] of [
          ['[.][.]/*.ts', 'deep/x.ts', 'matched'],
          ['[.][.]/[.][.]/b.md', 'b.md', 'two-level match'],
          ['*.ts', 'link/inside.ts', 'descendant'],
        ]) {
          const result = await run(
            { pattern, path: path.join(root, 'link') },
            tool,
          );
          const expected = path.join(root, relative);
          expect(result.error).toBeUndefined();
          expect(result.collectedFilePaths).toEqual([expected]);
          expect(result.llmContent).toContain(expected);
          expect(await fs.readFile(result.collectedFilePaths![0], 'utf8')).toBe(
            content,
          );
        }
      },
    );

    it('searches when the containment root is a symlink to the search dir', async () => {
      // `createManagedToolSet` passes the raw target directory as the
      // containment root while the search directories are canonicalized, so
      // one directory reaches the walk under two spellings. Judging walked
      // entries only against the raw spelling prunes the whole walk and
      // answers "No files found" with no error.
      //
      // 日本語
      // createManagedToolSet は封じ込めルートとして生の（正規化していない）対象ディレクトリを渡す一方、
      // 検索ディレクトリは正規化（realpath）される。そのため同じディレクトリが 2 通りの表記で走査に届く。
      // 走査したエントリを生の表記だけで判定すると、走査全体が刈られて、エラーも無く「No files found」になってしまう。
      await fs.symlink('session', path.join(tempRootDir, 'link'));
      const linked = path.join(tempRootDir, 'link');
      const containedByLink = () =>
        new GlobTool(mockConfig, { containmentRoot: linked });

      const result = await run(
        { pattern: '**/*', path: session },
        containedByLink(),
      );
      expect(result.collectedFilePaths).toContain(
        path.join(session, 'src', 'index.ts'),
      );

      // The realpath arm still holds under the linked spelling.
      // リンク表記のルートでも、実パスによる封じ込め判定は引き続き効いている（外部の secret は出ない）。
      const escaping = await run(
        { pattern: 'peek/**/*', path: session },
        containedByLink(),
      );
      expect(escaping.collectedFilePaths ?? []).not.toContain(
        path.join(tempRootDir, 'web', 'secret.txt'),
      );
      expect(String(escaping.llmContent)).not.toContain('sibling');
    });

    // 【補足】containmentRoot を指定しない通常のツールは、従来どおりルート外も検索できる（封じ込めはオプトイン）。
    it('leaves the ordinary tool able to search outside', async () => {
      const result = await run({
        pattern: '[.][.]/web/secret.txt',
        path: session,
      });
      expect(result.collectedFilePaths).toContain(
        path.join(tempRootDir, 'web/secret.txt'),
      );
    });
  });

  // 【補足】getDescription(): UI に表示する短い説明。プロジェクト内は相対パス、外は ~ 表記の絶対パス。
  describe('getDescription', () => {
    const descriptionOf = (params: GlobToolParams) =>
      globTool.build(params).getDescription();

    it('should generate correct description with pattern only', () => {
      expect(descriptionOf({ pattern: '*.ts' })).toBe("'*.ts'");
    });

    it('should show project-internal paths relative to the project root', () => {
      expect(descriptionOf({ pattern: '*.ts', path: 'sub' })).toBe(
        "'*.ts' in sub",
      );
    });

    it('should show . for the project root itself', () => {
      expect(descriptionOf({ pattern: '*.ts', path: '.' })).toBe("'*.ts' in .");
    });

    it('should keep paths outside the project absolute (never project-relative)', () => {
      const outside = path.resolve(os.tmpdir());
      expect(descriptionOf({ pattern: '*.ts', path: outside })).toBe(
        `'*.ts' in ${tildeifyPath(outside)}`,
      );
    });
  });

  // 【補足】既定の権限: ワークスペース内の検索は確認なし（allow）、ホーム配下などワークスペース外はユーザー確認（ask）。
  describe('getDefaultPermission', () => {
    it('should return allow for paths within workspace', async () => {
      const permission = await globTool
        .build({ pattern: '*', path: 'sub' })
        .getDefaultPermission();
      expect(permission).toBe('allow');
    });

    it('should return ask for tilde paths outside workspace', async () => {
      const permission = await globTool
        .build({ pattern: '*', path: '~/outside-workspace' })
        .getDefaultPermission();
      expect(permission).toBe('ask');
    });
  });
});

// 【補足】sortFileEntries(entries, now, recencyThresholdMs) の単体テスト。並べ方の規則:
//  1. 更新が閾値（既定 24 時間）以内の「最近のファイル」を先に、更新日時の新しい順で並べる
//  2. それより古いファイルはその後ろに、パスのアルファベット順で並べる
// 最近触ったファイルほどモデルが関心を持つ可能性が高く、古いものは安定した順序にするための設計【推測】。
describe('sortFileEntries', () => {
  const nowTimestamp = new Date('2024-01-15T12:00:00.000Z').getTime();
  const oneDayInMs = 24 * 60 * 60 * 1000;
  const hourMs = 60 * 60 * 1000;

  /** An entry last modified `agoMs` before `nowTimestamp`. （nowTimestamp の `agoMs` ミリ秒前に更新されたエントリ） */
  const entry = (fullpath: string, agoMs: number): GlobPath => ({
    fullpath: () => fullpath,
    mtimeMs: nowTimestamp - agoMs,
  });
  const sortedPaths = (entries: GlobPath[], thresholdMs = oneDayInMs) =>
    sortFileEntries(entries, nowTimestamp, thresholdMs).map((e) =>
      e.fullpath(),
    );

  it('should sort a mix of recent and older files correctly', () => {
    const older1 = oneDayInMs + hourMs; // 25 hours ago （25 時間前なので古い扱い）
    const older2 = oneDayInMs + 2 * hourMs; // 26 hours ago （26 時間前なので古い扱い）

    expect(
      sortedPaths([
        entry('older_zebra.txt', older2),
        entry('recent_alpha.txt', hourMs),
        entry('older_apple.txt', older1),
        entry('recent_beta.txt', 2 * hourMs),
        entry('older_banana.txt', older1), // Same mtime as apple （apple と同じ更新日時）
      ]),
    ).toEqual([
      'recent_alpha.txt', // Recent, newest （最近・最も新しい）
      'recent_beta.txt', // Recent, older （最近・それより古い）
      'older_apple.txt', // Older, alphabetical （古い・アルファベット順）
      'older_banana.txt', // Older, alphabetical （古い・アルファベット順）
      'older_zebra.txt', // Older, alphabetical （古い・アルファベット順）
    ]);
  });

  it('should sort only recent files by mtime descending', () => {
    // b is the newest, a the oldest recent
    // b が最も新しく、a は「最近」の中で最も古い
    expect(
      sortedPaths([
        entry('c.txt', 2000),
        entry('a.txt', 3000),
        entry('b.txt', 1000),
      ]),
    ).toEqual(['b.txt', 'c.txt', 'a.txt']);
  });

  it('should sort only older files alphabetically by path', () => {
    const olderMs = 2 * oneDayInMs; // All equally old （すべて同じだけ古い）
    expect(
      sortedPaths([
        entry('zebra.txt', olderMs),
        entry('apple.txt', olderMs),
        entry('banana.txt', olderMs),
      ]),
    ).toEqual(['apple.txt', 'banana.txt', 'zebra.txt']);
  });

  it('should handle an empty array', () => {
    expect(sortFileEntries([], nowTimestamp, oneDayInMs)).toEqual([]);
  });

  it('should correctly sort files when mtimes are identical for older files', () => {
    const olderMs = 2 * oneDayInMs;
    expect(
      sortedPaths([entry('b.txt', olderMs), entry('a.txt', olderMs)]),
    ).toEqual(['a.txt', 'b.txt']);
  });

  // 【補足】最近のファイルで更新日時が同じ場合は順序を規定しない（両方含まれることだけを確認）。
  it('should correctly sort files when mtimes are identical for recent files (maintaining mtime sort)', () => {
    const paths = sortedPaths([entry('b.txt', 1000), entry('a.txt', 1000)]);
    expect(paths).toContain('a.txt');
    expect(paths).toContain('b.txt');
    expect(paths.length).toBe(2);
  });

  it('should use recencyThresholdMs parameter correctly', () => {
    const customThresholdMs = 1000; // 1 second （閾値を 1 秒にする）
    expect(
      sortedPaths(
        [
          entry('older_file.txt', 1000 + 1), // Barely older （閾値をわずかに超えて古い）
          entry('recent_file.txt', 1000 - 1), // Barely recent （閾値をわずかに下回って最近）
        ],
        customThresholdMs,
      ),
    ).toEqual(['recent_file.txt', 'older_file.txt']);
  });
});

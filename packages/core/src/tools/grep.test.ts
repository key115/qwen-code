/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: GrepTool（packages/core/src/tools/grep.ts、LLM が呼ぶ「ファイル内容の正規表現検索」ツール）の単体テスト。
// GrepTool は次の 3 段階の戦略で検索する:
//   1. git grep（.git があり git コマンドが使える場合）
//   2. システムの grep（git ls-files で得た「git が無視しないファイル一覧（corpus）」に絞って実行）
//   3. JavaScript フォールバック（glob の globStream でファイルを列挙して 1 行ずつ RegExp 照合）
// 本テストは child_process をモックして 1・2 を失敗させ、主に 3 の挙動（マッチ整形・件数・切り詰め）を検証する。
// 後半の describe では spawn モックを差し替え、引数列（argv）の安全性や 2 のフォールバック動作も検証する。
// 検索結果のファイルは FileReadCache（services/fileReadCache.ts）に「部分読み込み済み」として記録されることも確認する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import type { GrepToolParams } from './grep.js';
import { GrepTool } from './grep.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { tildeifyPath } from '../utils/paths.js';
import { ToolErrorType } from './tool-error.js';
import type { ToolResult } from './tools.js';
import * as glob from 'glob';
import { FileReadCache } from '../services/fileReadCache.js';

// 【補足】`{ spy: true }` は glob モジュールの実装を本物のまま残しつつ、関数呼び出しを監視・差し替え可能にする指定。
// 後の「GREP_EXECUTION_ERROR」テストで globStream だけを失敗させるために使う。
vi.mock('glob', { spy: true });

// Mock the child_process module to control grep/git grep behavior
//
// 日本語
// grep / git grep の挙動を制御するため child_process モジュールをモックする。
// 【補足】既定では spawn した子プロセスが必ず 'error'（コマンドが見つからない）と終了コード 1 を返すので、
// GrepTool は戦略 1・2 を諦めて JavaScript フォールバックに落ちる。テスト環境の git/grep の有無に左右されないための工夫。
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      // Create a proper mock EventEmitter-like child process
      // きちんと動く EventEmitter 風のモック子プロセスを作る。
      // 【補足】listeners はイベント名 → コールバック集合の Map。Java の Map<String, Set<Consumer>> に相当する。
      const listeners: Map<
        string,
        Set<(...args: unknown[]) => void>
      > = new Map();

      const createStream = () => ({
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
          const key = `stream:${event}`;
          if (!listeners.has(key)) listeners.set(key, new Set());
          listeners.get(key)!.add(cb);
        }),
        removeListener: vi.fn(
          (event: string, cb: (...args: unknown[]) => void) => {
            const key = `stream:${event}`;
            listeners.get(key)?.delete(cb);
          },
        ),
      });

      return {
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
          const key = `child:${event}`;
          if (!listeners.has(key)) listeners.set(key, new Set());
          listeners.get(key)!.add(cb);

          // Simulate command not found or error for git grep and system grep
          // to force it to fall back to JS implementation.
          //
          // 日本語
          // git grep もシステム grep も「コマンドが見つからない」かエラーになったように見せかけ、
          // JS 実装へのフォールバックを強制する。
          // 【補足】setTimeout(..., 0) でコールバックを非同期に呼ぶのは、本物の子プロセスと同様に
          // 「リスナー登録が終わった後」でイベントが届くようにするため。
          if (event === 'error') {
            setTimeout(() => cb(new Error('Command not found')), 0);
          } else if (event === 'close') {
            setTimeout(() => cb(1), 0); // Exit code 1 for error （エラーを示す終了コード 1）
          }
        }),
        removeListener: vi.fn(
          (event: string, cb: (...args: unknown[]) => void) => {
            const key = `child:${event}`;
            listeners.get(key)?.delete(cb);
          },
        ),
        stdout: createStream(),
        stderr: createStream(),
        connected: false,
        disconnect: vi.fn(),
      };
    }),
    exec: vi.fn(
      (
        cmd: string,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        // Mock exec to fail for git grep commands
        // git grep コマンド用に exec が失敗するようモックする
        callback(new Error('Command not found'), '', '');
      },
    ),
  };
});

// 【補足】GrepTool 全体のテスト。各テストの前に一時ディレクトリ（tempRootDir）へ 4 つのファイルを作り、
// それをワークスペースとして検索させる。
describe('GrepTool', () => {
  let tempRootDir: string;
  let grepTool: GrepTool;
  let fileReadCache: FileReadCache;
  const abortSignal = new AbortController().signal;

  // 【補足】Config（設定オブジェクト）のうち GrepTool が使うメソッドだけを持つ最小モック。
  // `as unknown as Config` は「型チェックを一度外して Config とみなす」TypeScript のキャスト（Java の強制キャストに近い）。
  // 出力上限（25000 文字・1000 行）は LLM に返す文字列の切り詰めしきい値。
  const mockConfig = {
    getTargetDir: () => tempRootDir,
    getWorkspaceContext: () => createMockWorkspaceContext(tempRootDir),
    getFileExclusions: () => ({
      getGlobExcludes: () => [],
    }),
    getTruncateToolOutputThreshold: () => 25000,
    getTruncateToolOutputLines: () => 1000,
  } as unknown as Config;

  // 【補足】テスト用ヘルパー群:
  //   - run: パラメータ検証付きで呼び出しオブジェクト（invocation）を作り execute する。
  //   - expectContent: LLM 向け出力（llmContent）に各文字列が含まれることを確認する。
  //   - multiDirTool: 追加のワークスペースディレクトリを持つ GrepTool を作る（複数ディレクトリ検索のテスト用）。
  //   - setThreshold: 出力文字数のしきい値を書き換え、切り詰め（truncation）を起こさせる。
  const run = (params: GrepToolParams, tool = grepTool) =>
    tool.build(params).execute(abortSignal);
  const expectContent = (result: ToolResult, ...parts: string[]) => {
    for (const part of parts) expect(result.llmContent).toContain(part);
  };
  const multiDirTool = (extraDirs: string[]) =>
    new GrepTool({
      getTargetDir: () => tempRootDir,
      getWorkspaceContext: () =>
        createMockWorkspaceContext(tempRootDir, extraDirs),
      getFileExclusions: () => ({
        getGlobExcludes: () => [],
      }),
      getTruncateToolOutputThreshold: () => 25000,
      getTruncateToolOutputLines: () => 1000,
    } as unknown as Config);
  const setThreshold = (threshold: number) =>
    Object.assign(mockConfig, {
      getTruncateToolOutputThreshold: () => threshold,
    });

  // 【補足】FileReadCache を毎回新しくし、mockConfig に後付けで差し込む（Object.assign で既存オブジェクトにメソッドを追加）。
  // 前のテストの読み込み記録やしきい値変更が次のテストに漏れないようにするため。
  beforeEach(async () => {
    fileReadCache = new FileReadCache();
    Object.assign(mockConfig, {
      getTruncateToolOutputThreshold: () => 25000,
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: () => false,
    });
    tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grep-tool-root-'));
    grepTool = new GrepTool(mockConfig);

    await fs.mkdir(path.join(tempRootDir, 'sub'));
    for (const [file, text] of [
      ['fileA.txt', 'hello world\nsecond line with world'],
      ['fileB.js', 'const foo = "bar";\nfunction baz() { return "hello"; }'],
      ['sub/fileC.txt', 'another world in sub dir'],
      ['sub/fileD.md', '# Markdown file\nThis is a test.'],
    ]) {
      await fs.writeFile(path.join(tempRootDir, file), text);
    }
  });

  afterEach(async () => {
    await fs.rm(tempRootDir, { recursive: true, force: true });
  });

  // 【補足】validateToolParams: LLM から渡されたパラメータ（JSON Schema 準拠か、正規表現として正しいか、
  // パスが存在するディレクトリか）を実行前に検査する。正常なら null、異常ならエラーメッセージ文字列を返す。
  describe('validateToolParams', () => {
    it.each<[string, GrepToolParams]>([
      [
        'should return null for valid params (pattern only)',
        { pattern: 'hello' },
      ],
      [
        'should return null for valid params (pattern and path)',
        { pattern: 'hello', path: '.' },
      ],
      [
        'should return null for valid params (pattern, path, and glob)',
        { pattern: 'hello', path: '.', glob: '*.txt' },
      ],
      [
        'should return null for a positive integer limit',
        { pattern: 'hello', limit: 2 },
      ],
    ])('%s', (_title, params) => {
      expect(grepTool.validateToolParams(params)).toBeNull();
    });

    // 【補足】limit は 1 以上の整数でなければならない（JSON Schema の minimum / type: integer による検証メッセージ）。
    it.each([
      [0, 'params/limit must be >= 1'],
      [-1, 'params/limit must be >= 1'],
      [1.5, 'params/limit must be integer'],
    ])('should return error for invalid limit %s', (limit, expectedError) => {
      const params: GrepToolParams = { pattern: 'hello', limit };
      expect(grepTool.validateToolParams(params)).toBe(expectedError);
    });

    it('should return error if pattern is missing', () => {
      const params = { path: '.' } as unknown as GrepToolParams;
      expect(grepTool.validateToolParams(params)).toBe(
        `params must have required property 'pattern'`,
      );
    });

    it('should return error for invalid regex pattern', () => {
      expect(grepTool.validateToolParams({ pattern: '[[' })).toContain(
        'Invalid regular expression pattern',
      );
    });

    it('should return error if path does not exist', () => {
      const params: GrepToolParams = { pattern: 'hello', path: 'nonexistent' };
      // Check for the core error message, as the full path might vary
      // パスは環境で変わり得るので、エラーメッセージの中心部分だけを確認する
      expect(grepTool.validateToolParams(params)).toContain(
        'Path does not exist:',
      );
      expect(grepTool.validateToolParams(params)).toContain('nonexistent');
    });

    it('should return error if path is a file, not a directory', async () => {
      const filePath = path.join(tempRootDir, 'fileA.txt');
      expect(
        grepTool.validateToolParams({ pattern: 'hello', path: filePath }),
      ).toContain(`Path is not a directory: ${filePath}`);
    });

    // 【補足】`it.skipIf(条件)` は条件が真ならテストをスキップする。Windows ではバックスラッシュがパス区切りなので
    // 「シェル風のエスケープ `\ `」の解除をテストできないため除外している。
    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped path',
      async () => {
        // Create a directory with a space so the unescaped path exists
        // 空白を含むディレクトリを作り、エスケープ解除後のパスが実在するようにする
        // 【補足】LLM が `sub\ dir` のようにシェル流にエスケープしたパスを渡しても、`sub dir` として扱えることを検証する。
        // validateToolParams は params.path を解除後の値に書き換える（副作用）点にも注意。
        const dirWithSpace = path.join(tempRootDir, 'sub dir');
        await fs.mkdir(dirWithSpace);
        const params: GrepToolParams = {
          pattern: 'hello',
          path: path.join(tempRootDir, 'sub\\ dir'),
        };
        expect(grepTool.validateToolParams(params)).toBeNull();
        expect(params.path).toBe(dirWithSpace);
      },
    );
  });

  // 【補足】execute: 実際に検索を実行し、LLM 向け文字列（llmContent）と UI 表示用（returnDisplay）を検証する。
  describe('execute', () => {
    it('should find matches for a simple pattern in all files', async () => {
      const result = await run({ pattern: 'world' });
      expectContent(
        result,
        'Found 3 matches for pattern "world" in the workspace directory',
        'File: fileA.txt',
        'L1: hello world',
        'L2: second line with world',
        `File: ${path.join('sub', 'fileC.txt')}`,
        'L1: another world in sub dir',
      );
      expect(result.returnDisplay).toBe('Found 3 matches');
      // 【補足】resultFilePaths: マッチしたファイルの絶対パス一覧。呼び出し側（ツールスケジューラなど）が利用する。
      // さらに、マッチしたファイルは FileReadCache に「新鮮（fresh）だが全体は読んでいない（lastReadWasFull=false）」として
      // 記録される。後で read_file 等がキャッシュ状態を判断する材料になる。
      const fileA = path.join(tempRootDir, 'fileA.txt');
      const fileC = path.join(tempRootDir, 'sub', 'fileC.txt');
      expect(result.resultFilePaths).toEqual([fileA, fileC]);

      for (const file of [fileA, fileC]) {
        const read = fileReadCache.check(await fs.stat(file));
        expect(read.state).toBe('fresh');
        if (read.state === 'fresh') {
          expect(read.entry.lastReadWasFull).toBe(false);
          expect(read.entry.lastReadCacheable).toBe(true);
        }
      }
    });

    // parseGrepOutput is private. A match is written as its expected
    // [filePath, line, lineNumber]; absoluteFilePath is derived from it.
    //
    // 日本語
    // parseGrepOutput は private メソッドである。各マッチは期待値 [filePath, line, lineNumber] として書き、
    // absoluteFilePath はそこから導出する。
    // 【補足】TypeScript の private はコンパイル時のみの制約なので、`as unknown as {...}` で型を付け替えれば
    // テストから呼び出せる（Java のリフレクションに相当する手軽な抜け道）。
    type Match = [string, string, number];
    const parse = (output: string) =>
      (
        grepTool.build({ pattern: 'world' }) as unknown as {
          parseGrepOutput: (output: string, basePath: string) => unknown[];
        }
      ).parseGrepOutput(output, tempRootDir);
    const matchOf = ([filePath, line, lineNumber]: Match) => ({
      absoluteFilePath: path.join(tempRootDir, filePath),
      filePath,
      line,
      lineNumber,
    });

    // These cases check only the first parsed match.
    // 以下のケースは、解析結果の最初のマッチだけを確認する。
    // 【補足】ファイルパスにコロンが含まれる場合でも正しく分割できるかが主眼。NUL（\0）区切り形式
    // （git grep -z / grep --null）なら曖昧さなく分割でき、CRLF の \r も行末から除去される。
    it.each<[string, string, Match]>([
      [
        'normalizes CRLF fallback grep output without dropping result paths',
        'crlf.txt:1:hello world\r\n',
        ['crlf.txt', 'hello world', 1],
      ],
      [
        'parses plain grep output for paths containing colons',
        `${path.join('dir:name', 'file.txt')}:1:hello: world\n`,
        [path.join('dir:name', 'file.txt'), 'hello: world', 1],
      ],
      [
        'parses git grep -z output for paths containing colons',
        `${path.join('notes', '2026-06-19T09:20:00.txt')}\0${12}\0hello: world\n`,
        [path.join('notes', '2026-06-19T09:20:00.txt'), 'hello: world', 12],
      ],
      [
        'parses system grep --null output for paths containing colons',
        `${path.join('dir:123:file.txt')}\0${12}:hello: world\n`,
        [path.join('dir:123:file.txt'), 'hello: world', 12],
      ],
    ])('%s', (_title, output, first) => {
      expect(parse(output)[0]).toMatchObject(matchOf(first));
    });

    // 【補足】複数マッチ・末尾改行なし・壊れたレコード・「Binary file ... matches」通知行などが混ざった出力でも、
    // 有効なマッチだけを順序どおり取り出せることを検証する。
    it.each<[string, string, Match[]]>([
      [
        'parses multiple git grep -z matches',
        `first.txt\0${1}\0hello world\nsecond.txt\0${2}\0world again\n`,
        [
          ['first.txt', 'hello world', 1],
          ['second.txt', 'world again', 2],
        ],
      ],
      [
        'parses git grep -z output without a trailing newline',
        `tail.txt\0${3}\0world at eof`,
        [['tail.txt', 'world at eof', 3]],
      ],
      [
        'skips unframed binary notices in git grep -z output',
        `Binary file binary.bin matches\nnormal.txt\0${7}\0hello world\n`,
        [['normal.txt', 'hello world', 7]],
      ],
      [
        'parses multiple system grep --null matches',
        `first.txt\0${1}:hello world\nsecond.txt\0${2}:world again\n`,
        [
          ['first.txt', 'hello world', 1],
          ['second.txt', 'world again', 2],
        ],
      ],
      [
        'parses system grep --null output without a trailing newline',
        `tail.txt\0${3}:world at eof`,
        [['tail.txt', 'world at eof', 3]],
      ],
      [
        'skips malformed system grep --null records and keeps following matches',
        `broken.txt\0missing-separator\nvalid.txt\0${4}:world after malformed\n`,
        [['valid.txt', 'world after malformed', 4]],
      ],
      [
        'skips unframed binary notices in system grep --null output',
        `Binary file ./binary.bin matches\nnormal.txt\0${7}:hello world\n`,
        [['normal.txt', 'hello world', 7]],
      ],
    ])('%s', (_title, output, expected) => {
      const matches = parse(output);
      expect(matches).toHaveLength(expected.length);
      expected.forEach((match, i) => {
        expect(matches[i]).toMatchObject(matchOf(match));
      });
    });

    // 【補足】文字数しきい値を極端に小さく（22 文字）して、1 行が途中までしか表示されない場合でも、
    // そのファイルが resultFilePaths に含まれることを確認する。
    it('includes result paths for partially rendered match lines', async () => {
      setThreshold(22);
      const partial = path.join(tempRootDir, 'partial.ts');
      await fs.writeFile(partial, 'partial marker');

      const result = await run({ pattern: 'marker', glob: '*.ts' });

      expect(result.returnDisplay).toContain('truncated');
      expect(result.resultFilePaths).toEqual([partial]);
    });

    // 【補足】切り詰めで LLM に見えなくなったマッチのファイルは resultFilePaths に含めない
    // （LLM が見ていないファイルを「読んだ」扱いにしないため）。
    it('only reports result paths for matches visible before character truncation', async () => {
      setThreshold(30);
      const allResultPaths = [
        path.join(tempRootDir, 'a.ts'),
        path.join(tempRootDir, 'z.ts'),
      ];
      await fs.writeFile(allResultPaths[0], 'visible marker');
      await fs.writeFile(allResultPaths[1], 'hidden marker');

      const result = await run({ pattern: 'marker', glob: '*.ts' });

      expect(result.returnDisplay).toContain('truncated');
      expect(result.resultFilePaths?.length).toBeLessThan(
        allResultPaths.length,
      );
      for (const resultPath of result.resultFilePaths ?? []) {
        expect(allResultPaths).toContain(resultPath);
      }
    });

    it('declares its raw size unknown once it bounds its own output', async () => {
      // The scheduler measures an undeclared producer body itself. A bounded
      // render must not be offered as its own pre-reduction size (#13652 R2-5).
      //
      // 日本語
      // スケジューラは、生サイズを申告しないツール（producer）の本文サイズを自分で測る。
      // ツール自身が出力を切り詰めた（bounded）場合、その切り詰め後の表示を「縮小前のサイズ」として申告してはならない（#13652 R2-5）。
      // 【補足】そのため切り詰めた場合は rawOutputSize=null（不明）と truncatedByProducer=true を返し、
      // 切り詰めていない場合はどちらも undefined のままにする。
      const whole = await run({ pattern: 'world' });
      expect(whole.llmContent).not.toContain('truncated');
      expect(whole.rawOutputSize).toBeUndefined();

      const bounded = await run({ pattern: 'world', limit: 1 });
      expect(bounded.llmContent).toContain('truncated');
      expect(bounded.rawOutputSize).toBeNull();
      expect(bounded.truncatedByProducer).toBe(true);
      expect(whole.truncatedByProducer).toBeUndefined();
    });

    it('should find matches in a specific path', async () => {
      const result = await run({ pattern: 'world', path: 'sub' });
      expectContent(
        result,
        'Found 1 match for pattern "world" in path "sub"',
        'File: fileC.txt', // Path relative to 'sub' （'sub' からの相対パス）
        'L1: another world in sub dir',
      );
      expect(result.returnDisplay).toBe('Found 1 match');
    });

    it('should find matches with a glob filter', async () => {
      const result = await run({ pattern: 'hello', glob: '*.js' });
      expectContent(
        result,
        'Found 1 match for pattern "hello" in the workspace directory (filter: "*.js"):',
        'File: fileB.js',
        'L2: function baz() { return "hello"; }',
      );
      expect(result.returnDisplay).toBe('Found 1 match');
    });

    it('should find matches with a glob filter and path', async () => {
      await fs.writeFile(
        path.join(tempRootDir, 'sub', 'another.js'),
        'const greeting = "hello";',
      );
      const result = await run({ pattern: 'hello', path: 'sub', glob: '*.js' });
      expectContent(
        result,
        'Found 1 match for pattern "hello" in path "sub" (filter: "*.js")',
        'File: another.js',
        'L1: const greeting = "hello";',
      );
      expect(result.returnDisplay).toBe('Found 1 match');
    });

    it('should return "No matches found" when pattern does not exist', async () => {
      const result = await run({ pattern: 'nonexistentpattern' });
      expectContent(
        result,
        'No matches found for pattern "nonexistentpattern" in the workspace directory.',
      );
      expect(result.returnDisplay).toBe('No matches found');
    });

    it('should handle regex special characters correctly', async () => {
      // Matches 'const foo = "bar";'
      // 'const foo = "bar";' にマッチする
      expectContent(
        await run({ pattern: 'foo.*bar' }),
        'Found 1 match for pattern "foo.*bar" in the workspace directory:',
        'File: fileB.js',
        'L1: const foo = "bar";',
      );
    });

    // 【補足】JS フォールバックは既定で大文字小文字を区別しない（RegExp の 'i' フラグ）ことを確認する。
    it('should be case-insensitive by default (JS fallback)', async () => {
      expectContent(
        await run({ pattern: 'HELLO' }),
        'Found 2 matches for pattern "HELLO" in the workspace directory:',
        'File: fileA.txt',
        'L1: hello world',
        'File: fileB.js',
        'L2: function baz() { return "hello"; }',
      );
    });

    it('should throw an error if params are invalid', async () => {
      const params = { path: '.' } as unknown as GrepToolParams; // Invalid: pattern missing （不正: pattern が無い）
      expect(() => grepTool.build(params)).toThrow(
        /params must have required property 'pattern'/,
      );
    });

    // 【補足】globStream が例外を投げたら、例外を外に漏らさず ToolErrorType.GREP_EXECUTION_ERROR 付きの結果を返すことを確認する。
    // mockReset で後続テストへの影響を消している。
    it('should return a GREP_EXECUTION_ERROR on failure', async () => {
      vi.mocked(glob.globStream).mockRejectedValue(new Error('Glob failed'));
      const result = await run({ pattern: 'hello' });
      expect(result.error?.type).toBe(ToolErrorType.GREP_EXECUTION_ERROR);
      vi.mocked(glob.globStream).mockReset();
    });
  });

  // 【補足】ワークスペースが複数ディレクトリで構成される場合の検索範囲・パス表記・重複除去を検証する。
  describe('multi-directory workspace', () => {
    it('should search across all workspace directories when no path is specified', async () => {
      // Despite the title, with no path the search covers only the target
      // directory (first workspace directory), not every workspace directory.
      //
      // 日本語
      // テスト名とは裏腹に、パス指定なしの場合でもここで検索されるのはターゲットディレクトリ
      // （最初のワークスペースディレクトリ）だけで、全ワークスペースディレクトリではない。
      // 【補足】このテストの run() は追加ディレクトリを持たない grepTool を使うため、実質単一ディレクトリの検索になる。
      expectContent(
        await run({ pattern: 'world' }),
        'Found 3 matches for pattern "world" in the workspace directory',
        'fileA.txt',
        'L1: hello world',
        'L2: second line with world',
        'fileC.txt',
        'L1: another world in sub dir',
      );
    });

    it('should search only specified path within workspace directories', async () => {
      const secondDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'grep-tool-second-'),
      );
      await fs.mkdir(path.join(secondDir, 'sub'));
      await fs.writeFile(
        path.join(secondDir, 'sub', 'test.txt'),
        'hello from second sub directory',
      );

      // Search only in the 'sub' directory of the first workspace
      // 最初のワークスペースの 'sub' ディレクトリだけを検索する
      const result = await run(
        { pattern: 'world', path: 'sub' },
        multiDirTool([secondDir]),
      );

      expectContent(
        result,
        'Found 1 match for pattern "world" in path "sub"',
        'File: fileC.txt',
        'L1: another world in sub dir',
      );
      // Should not contain matches from second directory
      // 2 つ目のディレクトリのマッチを含んではならない
      expect(result.llmContent).not.toContain('test.txt');

      await fs.rm(secondDir, { recursive: true, force: true });
    });

    it('should convert relative paths to absolute when searching multiple directories', async () => {
      const secondDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'grep-tool-second-'),
      );
      await fs.writeFile(
        path.join(secondDir, 'extra.txt'),
        'world content in second dir',
      );

      // Paths from both directories are absolute.
      // 両ディレクトリからのパスはどちらも絶対パスになる。
      // 【補足】複数ディレクトリ検索では、どのディレクトリのファイルか区別できるよう相対パスを絶対パスへ変換する（grep.ts の execute()）。
      expectContent(
        await run({ pattern: 'world' }, multiDirTool([secondDir])),
        'across 2 workspace directories',
        `File: ${path.resolve(secondDir, 'extra.txt')}`,
        `File: ${path.resolve(tempRootDir, 'fileA.txt')}`,
      );

      await fs.rm(secondDir, { recursive: true, force: true });
    });

    it('should deduplicate matches from overlapping workspace directories', async () => {
      // Overlapping workspace dirs (parent + child) must list each file once.
      // 'sub dir' exists only in sub/fileC.txt, which lives under both
      // tempRootDir and subDir, so without deduplication it would appear twice.
      //
      // 日本語
      // ワークスペースディレクトリが重なる（親と子）場合でも、各ファイルは 1 回だけ列挙されなければならない。
      // 'sub dir' は sub/fileC.txt にしか無く、このファイルは tempRootDir と subDir の両方の配下にあるので、
      // 重複除去が無ければ 2 回現れてしまう。
      const subDir = path.join(tempRootDir, 'sub');
      const result = await run({ pattern: 'sub dir' }, multiDirTool([subDir]));
      expect(result.llmContent).toContain('Found 1 match');
    });
  });

  describe('search binary arguments', () => {
    // The pattern reaches git grep and system grep as an argv entry, so a
    // pattern that begins with a dash is indistinguishable from an option
    // unless it is introduced by `-e`. `validateToolParams` accepts it --
    // `new RegExp('-n')` is a perfectly good regex -- so the tool has to be the
    // one to disambiguate it.
    //
    // 日本語
    // パターンは argv の要素として git grep やシステム grep に渡るので、ハイフンで始まるパターンは
    // `-e` で導入しない限りオプションと区別できない。`validateToolParams` はそれを受け付ける
    // （`new RegExp('-n')` は正しい正規表現だから）ので、曖昧さを解消するのはツール自身の責任になる。
    // 【補足】ここでは spawn モックの呼び出し履歴（mock.calls）から実際に渡された引数列を取り出して検証する。
    // 既定の spawn モックは失敗を返すので、検索自体は JS フォールバックで完了する。
    const argsFor = (bin: string): string[][] =>
      vi
        .mocked(spawn)
        .mock.calls.filter((call) => call[0] === bin)
        .map((call) => call[1] as string[]);

    // True only when `b` directly follows `a`, which is what distinguishes the
    // pattern from the identically-spelled `-n` flag git grep already passes.
    //
    // 日本語
    // `a` の直後に `b` があるときだけ true。git grep が元々渡している同じ綴りの `-n` フラグと、
    // パターンとしての `-n` を区別するための判定。
    const hasAdjacent = (args: string[], a: string, b: string): boolean =>
      args.some((value, i) => value === a && args[i + 1] === b);

    // 【補足】指定したコマンド（git / grep）の全呼び出しで、パターンが `-e` の直後に置かれていることを確認するテスト本体を返す
    // 高階関数（関数を返す関数）。it.each にそのまま渡せる形にしている。
    const expectDashGuard = (bin: string) => async (pattern: string) => {
      await grepTool.build({ pattern }).execute(abortSignal);

      // git is also spawned for `ls-files` (fallback corpus); only grep
      // subcommand invocations carry the search pattern.
      //
      // 日本語
      // git は（フォールバック用 corpus 作成のため）`ls-files` でも起動される。検索パターンを持つのは grep サブコマンドの呼び出しだけ。
      // 【補足】args[4] がサブコマンド位置なのは、先頭 4 要素が `-c core.fsmonitor= -c log.showSignature=false` だから。
      const calls = argsFor(bin).filter(
        (args) => bin !== 'git' || args[4] === 'grep',
      );
      expect(calls).not.toHaveLength(0);
      for (const args of calls) {
        expect(hasAdjacent(args, '-e', pattern)).toBe(true);
      }
    };

    beforeEach(async () => {
      vi.mocked(spawn).mockClear();
      // isGitRepository only looks for a .git entry, so this is enough to make
      // the git grep strategy run before the system grep fallback.
      //
      // 日本語
      // isGitRepository は .git エントリの有無しか見ないので、これだけで git grep 戦略を
      // システム grep フォールバックより先に走らせられる。
      await fs.mkdir(path.join(tempRootDir, '.git'), { recursive: true });
    });

    it.each([['-n'], ['-i'], ['--color']])(
      'introduces the pattern "%s" with -e for git grep',
      expectDashGuard('git'),
    );

    it.skipIf(process.platform === 'win32').each([['-n'], ['-i'], ['--color']])(
      'introduces the pattern "%s" with -e for system grep',
      expectDashGuard('grep'),
    );

    // Guards against over-correcting: the surrounding argv has to keep its
    // shape. These assertions hold both before and after the fix.
    //
    // 日本語
    // 直しすぎ（over-correcting）への防御: 周囲の argv の形は保たれていなければならない。
    // これらのアサーションは修正の前後どちらでも成り立つ。
    it('leaves the rest of the argument list unchanged', async () => {
      await grepTool
        .build({ pattern: 'world', glob: '*.ts' })
        .execute(abortSignal);

      for (const args of argsFor('git').filter((a) => a[4] === 'grep')) {
        // Git only reads `-c` before the subcommand, so the guard has to stay
        // ahead of it.
        //
        // 日本語
        // git はサブコマンドより前にある `-c` しか読まないので、防御用の設定はサブコマンドの前に置き続ける必要がある。
        // 【補足】`core.fsmonitor=` を空にするのは、リポジトリに仕込まれた fsmonitor フックが任意コマンドを実行する
        // のを防ぐセキュリティ対策。
        expect(args.slice(0, 5)).toEqual([
          '-c',
          'core.fsmonitor=',
          '-c',
          'log.showSignature=false',
          'grep',
        ]);
        expect(args).toEqual(
          expect.arrayContaining(['--untracked', '-z', '-E']),
        );
        // The glob stays a pathspec, behind the `--` separator.
        // glob は `--` 区切りの後ろのパス指定（pathspec）のままである。
        expect(hasAdjacent(args, '--', '*.ts')).toBe(true);
      }
      for (const args of argsFor('grep')) {
        expect(args).toEqual(
          expect.arrayContaining(['-r', '-n', '-H', '-E', '--null']),
        );
        expect(args).toContain('--include=*.ts');
        // The search path stays the final operand.
        // 検索パスは最後のオペランドのまま。
        expect(args[args.length - 1]).toBe('.');
      }
    });

    // 【補足】戦略 2（システム grep）が `-r` の再帰走査ではなく、git ls-files で得た「git 管理対象＋未追跡（.gitignore 除外済み）」の
    // ファイル一覧（corpus）を明示的に渡して検索することを確認する。node_modules やビルド成果物を検索しないための仕組み。
    // okChild は指定した標準出力と終了コードを返す偽の子プロセス。
    it('scopes the system-grep fallback to the git-aware corpus', async () => {
      const okChild = (out: string, code: number) =>
        ({
          on: (event: string, cb: (...a: unknown[]) => void) => {
            if (event === 'close') setTimeout(() => cb(code), 0);
          },
          removeListener: () => {},
          stdout: {
            on: (event: string, cb: (c: Buffer) => void) => {
              if (event === 'data') setTimeout(() => cb(Buffer.from(out)), 0);
            },
          },
          stderr: { on: () => {} },
          kill: () => {},
          connected: false,
          disconnect: () => {},
        }) as unknown as ReturnType<typeof spawn>;
      // 【補足】既存の spawn 実装を退避し、finally で戻す（他の describe にモック差し替えが漏れないように）。
      const previousSpawnImpl = vi.mocked(spawn).getMockImplementation();
      vi.mocked(spawn).mockImplementation(
        (cmd: string, args: readonly string[]) => {
          if (cmd === 'git' && args[4] === 'ls-files') {
            // the corpus is lstat-filtered, so the entry has to be a real file
            // corpus は lstat で絞り込まれるので、エントリは実在するファイルでなければならない
            return okChild('fileA.txt' + '\0', 0);
          }
          // git grep errors out so the fallback strategies run
          // git grep をエラー終了させ、フォールバック戦略を走らせる
          if (cmd === 'git') return okChild('', 2);
          if (cmd === 'grep') {
            return okChild('fileA.txt' + '\0' + '1:hello world\n', 0);
          }
          return okChild('', 2);
        },
      );

      try {
        const result = await grepTool
          .build({ pattern: 'hello' })
          .execute(abortSignal);

        const gitCalls = argsFor('git');
        const lsFiles = gitCalls.find((a) => a[4] === 'ls-files');
        expect(lsFiles).toEqual(
          expect.arrayContaining([
            '--cached',
            '--others',
            '--exclude-standard',
          ]),
        );
        const grepCalls = argsFor('grep');
        expect(grepCalls).not.toHaveLength(0);
        for (const args of grepCalls) {
          // explicit corpus, not a recursive walk over ignored build output
          // 明示的な corpus を渡す。無視されたビルド成果物を再帰的に辿るのではない
          expect(args).not.toContain('-r');
          expect(args).toContain('fileA.txt');
          expect(hasAdjacent(args, '-e', 'hello')).toBe(true);
        }
        expect(result.llmContent).toContain('Found 1 match');
      } finally {
        // the override must not leak into later describes
        // この差し替えを後続の describe に漏らしてはならない
        if (previousSpawnImpl) {
          vi.mocked(spawn).mockImplementation(previousSpawnImpl);
        }
      }
    });
  });

  // Each test here pins one way the scoped corpus can fail without the search
  // noticing: a child that rejects, a child that never settles, an operand grep
  // resolves outside the search root, and a corpus entry whose spelling
  // diverges from the one the filesystem walk reports.
  //
  // 日本語
  // ここの各テストは、スコープ付き corpus が検索側に気付かれずに失敗し得るパターンを 1 つずつ固定する:
  // 子プロセスが reject する、子プロセスがいつまでも終わらない、grep が検索ルート外に解決するオペランド、
  // そしてファイルシステム走査が返す綴りと食い違う corpus エントリ。
  describe('fallback corpus failures', () => {
    const spawnMock = vi.mocked(spawn);
    let previousSpawnImpl: ReturnType<typeof spawnMock.getMockImplementation>;
    let realSpawn: typeof spawn;
    // Per fake child: did anything attach a reader to its stderr? An unread
    // pipe is what blocks the child forever.
    //
    // 日本語
    // 偽の子プロセスごとに「誰かが stderr に読み手を付けたか」を記録する。読まれないパイプこそが子プロセスを
    // 永久にブロックさせる原因になる。
    // 【補足】OS のパイプにはバッファ上限があり、親が読まないと子は書き込みで止まり終了しない（デッドロック）。
    let stderrDrained: boolean[];

    // 【補足】fakeChild: 指定の stdout / 終了コード / stderr を返す偽の子プロセス。stderr に 'data' リスナーが付いたら
    // stderrDrained[index] を true にして「読み手が付いた」ことを記録する。
    const fakeChild = (out: string, code: number, err = '') => {
      stderrDrained.push(false);
      const index = stderrDrained.length - 1;
      return {
        on: (event: string, cb: (...a: unknown[]) => void) => {
          if (event === 'close') setTimeout(() => cb(code), 0);
        },
        removeListener: () => {},
        stdout: {
          on: (event: string, cb: (c: Buffer) => void) => {
            if (event === 'data') setTimeout(() => cb(Buffer.from(out)), 0);
          },
        },
        stderr: {
          on: (event: string, cb: (c: Buffer) => void) => {
            if (event !== 'data') return;
            stderrDrained[index] = true;
            if (err) setTimeout(() => cb(Buffer.from(err)), 0);
          },
        },
        kill: () => {},
        connected: false,
        disconnect: () => {},
      } as unknown as ReturnType<typeof spawn>;
    };

    // `git grep` fails so the fallbacks run and `git ls-files` reports `corpus`.
    // `grep` then either really runs, fails the way an unsupported pattern does,
    // or exits 2 after printing a match with only tolerated diagnostics.
    //
    // 日本語
    // `git grep` は失敗させてフォールバックを走らせ、`git ls-files` は `corpus` を報告する。
    // その後 `grep` は、本物が実行されるか（real）、未対応パターンのように失敗するか（fail）、
    // 許容される診断だけを出しつつマッチを 1 件出力して終了コード 2 で終わるか（benign）のいずれかになる。
    const stubGit = (
      corpus: string[],
      { grep = 'real' }: { grep?: 'real' | 'fail' | 'benign' } = {},
    ) => {
      spawnMock.mockImplementation(
        (cmd: string, args: readonly string[], options?: unknown) => {
          if (cmd === 'git' && args[4] === 'ls-files') {
            return fakeChild(corpus.map((f) => `${f}\0`).join(''), 0);
          }
          if (cmd === 'git') return fakeChild('', 2);
          if (grep === 'fail') {
            return fakeChild(
              '',
              2,
              'grep: repetition-operator operand invalid',
            );
          }
          if (grep === 'benign') {
            return fakeChild(
              'fileA.txt' + '\0' + '1:hello world\n',
              2,
              'grep: gone.txt: Is a directory',
            );
          }
          return realSpawn(
            cmd,
            args,
            options as Parameters<typeof realSpawn>[2],
          );
        },
      );
    };

    // 【補足】これまでに spawn された grep 呼び出しの引数列だけを取り出すヘルパー。
    const grepArgv = (): string[][] =>
      spawnMock.mock.calls
        .filter((call) => call[0] === 'grep')
        .map((call) => call[1] as string[]);

    // 【補足】本物の spawn を importActual で取得しておき、stubGit の 'real' モードで使う。
    beforeEach(async () => {
      previousSpawnImpl = spawnMock.getMockImplementation();
      spawnMock.mockClear();
      stderrDrained = [];
      realSpawn = (
        await vi.importActual<typeof import('node:child_process')>(
          'node:child_process',
        )
      ).spawn;
      // isGitRepository only looks for a .git entry
      // isGitRepository は .git エントリの有無しか見ない
      await fs.mkdir(path.join(tempRootDir, '.git'), { recursive: true });
    });

    afterEach(() => {
      if (previousSpawnImpl) spawnMock.mockImplementation(previousSpawnImpl);
    });

    it.skipIf(process.platform === 'win32')(
      'recovers into the JavaScript strategy when the scoped grep rejects a pattern',
      async () => {
        stubGit(['fileA.txt']);

        // grep -E rejects the lookahead; the JavaScript strategy accepts it.
        // grep -E は先読み（lookahead）を拒否するが、JavaScript 戦略は受け付ける。
        // 【補足】システム grep が失敗しても、検索全体を失敗させず JS 戦略に回復（recover）することを確認する。
        const result = await grepTool
          .build({ pattern: '(?=world)' })
          .execute(abortSignal);

        expect(result.llmContent).toContain('fileA.txt');
      },
    );

    // 【補足】grep が想定外の診断（警告）を出した場合、終了コードが 0/1 でもその出力（誤った ERE 解釈によるマッチの恐れ）を
    // 信用せず、JS 戦略でやり直すことを確認する。
    it.each([0, 1])(
      'recovers into JavaScript on unexpected diagnostics with exit %i',
      async (code) => {
        stubGit(['fileA.txt']);
        const gitImpl = spawnMock.getMockImplementation()!;
        spawnMock.mockImplementation((cmd, args, options) =>
          cmd === 'grep'
            ? fakeChild(
                'fileA.txt' + '\0' + '1:wrong ERE match\n',
                code,
                'grep: warning: ? at start of expression',
              )
            : gitImpl(cmd, args, options),
        );

        const result = await grepTool
          .build({ pattern: 'world' })
          .execute(abortSignal);

        expect(result.llmContent).toContain('hello world');
        expect(result.llmContent).not.toContain('wrong ERE match');
      },
    );

    // 【補足】`-` という名前のファイルを grep にそのまま渡すと「標準入力を読め」と解釈されて止まってしまう。
    // `./-` として渡していること、2 秒でタイムアウトしないことを確認する。
    it.skipIf(process.platform === 'win32')(
      'searches a file named - without reading stdin',
      async () => {
        await fs.writeFile(path.join(tempRootDir, '-'), 'dash-file-content\n');
        stubGit(['-']);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        try {
          const result = await grepTool
            .build({ pattern: 'dash-file' })
            .execute(controller.signal);

          expect(result.llmContent).toContain('dash-file-content');
          expect(grepArgv().flat()).toContain('./-');
        } finally {
          clearTimeout(timeout);
        }
      },
    );

    // Root reads mode-000 files, so there would be no stderr to overflow.
    //
    // 日本語
    // root は権限 000 のファイルも読めるので、溢れるほどの stderr が出ない。そのため root 実行時はスキップする。
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'settles when grep writes more than a pipe of stderr',
      async () => {
        const dir = path.join(tempRootDir, 'unreadable');
        await fs.mkdir(dir);
        // One diagnostic per operand, ~133 bytes each: 1500 of them fill a
        // batch of the argument budget with ~160KB of stderr, which is over the
        // pipe capacity on both Linux (64KB) and macOS (128KB).
        //
        // 日本語
        // オペランドごとに約 133 バイトの診断が 1 つ出る。1500 個あれば引数予算 1 バッチ分で約 160KB の stderr になり、
        // Linux（64KB）と macOS（128KB）のどちらのパイプ容量も超える。
        const longName = 'u'.repeat(90);
        const corpus: string[] = [];
        await Promise.all(
          Array.from({ length: 1500 }, async (_, i) => {
            const rel = path.join('unreadable', `${i}-${longName}.txt`);
            const abs = path.join(tempRootDir, rel);
            await fs.writeFile(abs, 'needle\n');
            await fs.chmod(abs, 0o000);
            corpus.push(rel);
          }),
        );
        stubGit(corpus);

        // 【補足】Promise.race で「検索完了」と「10 秒タイマー」を競わせ、ハングせずに終わる（settle する）ことを確認する。
        const settled = await Promise.race([
          grepTool
            .build({ pattern: 'needle' })
            .execute(abortSignal)
            .then(() => true),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 10_000),
          ),
        ]);

        expect(settled).toBe(true);
      },
      30_000,
    );

    // 【補足】セキュリティテスト: corpus にワークスペース外を指すシンボリックリンクが含まれていても、
    // リンク先（ワークスペース外の秘密ファイル）の内容を検索結果に出してはならない。
    it.skipIf(process.platform === 'win32')(
      'does not search through a symlink the corpus lists',
      async () => {
        const outside = await fs.mkdtemp(
          path.join(os.tmpdir(), 'grep-corpus-outside-'),
        );
        try {
          await fs.writeFile(
            path.join(outside, 'secret.txt'),
            'leaked-target-content',
          );
          await fs.symlink(
            path.join(outside, 'secret.txt'),
            path.join(tempRootDir, 'allowed-link.txt'),
          );
          stubGit(['allowed-link.txt']);

          const result = await grepTool
            .build({ pattern: 'leaked-target' })
            .execute(abortSignal);

          // The no-match message echoes the pattern, so assert on the target's
          // content, which only a dereferenced symlink could surface.
          //
          // 日本語
          // マッチなしメッセージはパターンを復唱するので、シンボリックリンクを辿った場合にしか出ない
          // リンク先の内容でアサートする。
          expect(result.llmContent).not.toContain('leaked-target-content');
          expect(grepArgv().flat()).not.toContain('allowed-link.txt');
        } finally {
          await fs.rm(outside, { recursive: true, force: true });
        }
      },
    );

    // 【補足】git の索引（index）上の綴り（Needle.txt）とディスク上の綴り（needle.txt）が大文字小文字だけ違う場合の扱い。
    // 大文字小文字を同一視するファイルシステム（macOS / Windows）では検索され、区別する Linux では検索されないのが正しい。
    it('searches a case-divergent corpus entry only where the filesystem folds case', async () => {
      await fs.writeFile(
        path.join(tempRootDir, 'needle.txt'),
        'case-divergent-content',
      );
      // `fileA.txt` keeps the corpus non-empty on a case-sensitive filesystem,
      // where `Needle.txt` resolves to nothing and is dropped.
      //
      // 日本語
      // `fileA.txt` は、大文字小文字を区別するファイルシステムで corpus を空にしないためのもの。
      // そこでは `Needle.txt` は何にも解決されず除外される。
      stubGit(['fileA.txt', 'Needle.txt'], { grep: 'fail' });

      const result = await grepTool
        .build({ pattern: 'case-divergent' })
        .execute(abortSignal);

      // The no-match message echoes the pattern, so assert on the file content,
      // which only appears if the divergent entry was actually searched.
      //
      // 日本語
      // マッチなしメッセージはパターンを復唱するので、ファイル内容でアサートする。
      // 内容が出るのは、綴りの異なるエントリが実際に検索された場合だけ。
      if (process.platform === 'darwin' || process.platform === 'win32') {
        // git reports the index spelling while the walk reports the on-disk one,
        // and `--others` lists only the first because git treats them as one file.
        //
        // 日本語
        // git は索引の綴りを、ファイルシステム走査はディスク上の綴りを報告し、git は両者を同じファイルとみなすので
        // `--others` には前者しか載らない。
        expect(result.llmContent).toContain('case-divergent-content');
      } else {
        // The spellings are distinct paths here, so an entry git did not list
        // must stay outside the corpus.
        //
        // 日本語
        // ここでは両方の綴りは別のパスなので、git が列挙しなかったエントリは corpus の外に置かれ続けなければならない。
        expect(result.llmContent).not.toContain('case-divergent-content');
      }
    });

    // 【補足】grep の終了コード 2 は「エラーあり」だが、許容できる診断（例: ディレクトリを指定した）だけなら、
    // 出力済みのマッチは捨てずに使うことを確認する。
    it('keeps the matches grep printed when it exits 2 on tolerated diagnostics', async () => {
      stubGit(['fileA.txt'], { grep: 'benign' });

      // Nothing on disk matches this pattern, so a result at all proves the
      // batch was resolved with the stdout grep produced instead of rejected.
      //
      // 日本語
      // ディスク上にこのパターンに合うものは無いので、結果が出ること自体が「バッチが reject されず、
      // grep の出した stdout で resolve された」ことの証明になる。
      const result = await grepTool
        .build({ pattern: 'absent-from-disk' })
        .execute(abortSignal);

      expect(result.llmContent).toContain('hello world');
      expect(result.llmContent).not.toContain('No matches found');
    });

    // 【補足】spawn したすべての子プロセスの stderr に読み手が付いていること（パイプ詰まりによるハング防止）を確認する。
    it('attaches a stderr reader to every child it spawns', async () => {
      stubGit(['fileA.txt']);

      await grepTool.build({ pattern: 'hello' }).execute(abortSignal);

      expect(stderrDrained).not.toHaveLength(0);
      expect(stderrDrained).not.toContain(false);
    });

    // 【補足】ツール説明（LLM に提示する説明文）が大文字小文字を区別しないと約束しているので、
    // システム grep にも `--ignore-case` が付くことを確認する。
    it('searches the corpus case-insensitively, as the tool description promises', async () => {
      stubGit(['fileA.txt']);

      const result = await grepTool
        .build({ pattern: 'HELLO WORLD' })
        .execute(abortSignal);

      const argv = grepArgv();
      expect(argv).not.toHaveLength(0);
      for (const args of argv) {
        expect(args).toContain('--ignore-case');
      }
      expect(result.llmContent).toContain('hello world');
    });

    // 【補足】`--exclude-dir` は明示的に渡したファイルオペランドには効かないため、除外設定（例: node_modules）に当たる
    // ファイルは corpus の段階で取り除く必要がある。
    it('drops excluded directories from the corpus, which --exclude-dir cannot', async () => {
      const previousExclusions = mockConfig.getFileExclusions;
      Object.assign(mockConfig, {
        getFileExclusions: () => ({
          getGlobExcludes: () => ['**/node_modules/**'],
        }),
      });
      try {
        await fs.mkdir(path.join(tempRootDir, 'node_modules'));
        await fs.writeFile(
          path.join(tempRootDir, 'node_modules', 'dep.js'),
          'needle',
        );
        stubGit(['node_modules/dep.js', 'fileA.txt']);

        await grepTool.build({ pattern: 'needle' }).execute(abortSignal);

        const argv = grepArgv();
        expect(argv).not.toHaveLength(0);
        for (const args of argv) {
          expect(args).not.toContain('node_modules/dep.js');
          expect(args).toContain('fileA.txt');
        }
      } finally {
        Object.assign(mockConfig, {
          getFileExclusions: previousExclusions,
        });
      }
    });

    // 【補足】glob 指定は `--include=` として渡し、`-r` の再帰走査には戻らないことを確認する。
    it('passes the glob to the corpus branch as --include and never as -r', async () => {
      stubGit(['fileA.txt', 'fileB.js']);

      await grepTool
        .build({ pattern: 'hello', glob: '*.txt' })
        .execute(abortSignal);

      const argv = grepArgv();
      expect(argv).not.toHaveLength(0);
      for (const args of argv) {
        expect(args).toContain('--include=*.txt');
        expect(args).not.toContain('-r');
      }
    });

    it('batches the corpus over the argument budget and merges the matches', async () => {
      const dir = path.join(tempRootDir, 'batch');
      await fs.mkdir(dir);
      // 600 operands of ~255 bytes exceed the 128KiB budget, so this needs two
      // grep runs and has to merge what they return.
      //
      // 日本語
      // 約 255 バイトのオペランドが 600 個あると 128KiB の引数予算を超えるので、grep を 2 回以上に分けて実行し、
      // それぞれの結果をマージする必要がある。
      // 【補足】OS のコマンドライン長制限（ARG_MAX）を超えないよう、ファイル一覧をバッチに分割して grep を起動している。
      const longName = 'u'.repeat(240);
      const corpus: string[] = [];
      await Promise.all(
        Array.from({ length: 600 }, async (_, i) => {
          const rel = path.join('batch', `${i}-${longName}.txt`);
          await fs.writeFile(path.join(tempRootDir, rel), 'needle');
          corpus.push(rel);
        }),
      );
      stubGit(corpus, { grep: 'benign' });

      const result = await grepTool
        .build({ pattern: 'needle' })
        .execute(abortSignal);

      expect(grepArgv().length).toBeGreaterThan(1);
      expect(result.llmContent).toContain('hello world');
    });

    // 【補足】システム grep が失敗して JS 戦略に回復したときも、corpus に無いファイル（git が無視するもの等）は検索しないことを確認する。
    it('excludes from the JavaScript strategy what the corpus does not list', async () => {
      await fs.writeFile(
        path.join(tempRootDir, 'not-in-corpus.txt'),
        'corpus-only-needle',
      );
      stubGit(['fileA.txt'], { grep: 'fail' });

      const result = await grepTool
        .build({ pattern: 'corpus-only-needle' })
        .execute(abortSignal);

      expect(result.llmContent).not.toContain('not-in-corpus.txt');
      expect(result.llmContent).toContain('No matches found');
    });

    // 【補足】既に中断（abort）済みのシグナルで実行したら、フォールバックの再帰走査に逃げず「中断された」と報告することを確認する。
    it('reports an abort instead of falling back to the recursive walk', async () => {
      const controller = new AbortController();
      controller.abort();
      stubGit(['fileA.txt']);

      const result = await grepTool
        .build({ pattern: 'hello' })
        .execute(controller.signal);

      expect(grepArgv()).toHaveLength(0);
      // The corpus lookup is the first thing strategy 2 does, so a spawn here
      // means the cancellation was swallowed instead of propagated.
      //
      // 日本語
      // corpus の取得は戦略 2 が最初に行う処理なので、ここで spawn があったなら、キャンセルが伝播されず握りつぶされたことを意味する。
      expect(
        spawnMock.mock.calls.filter(
          (call) =>
            call[0] === 'git' && (call[1] as string[])[4] === 'ls-files',
        ),
      ).toHaveLength(0);
      expect(String(result.llmContent)).toMatch(/abort/i);
    });
  });

  // 【補足】getDescription: UI 表示や権限確認で使う「何をしようとしているか」の短い説明文
  // （例: `'testPattern' in src/app (filter: '*.ts')`）を検証する。
  describe('getDescription', () => {
    const describeParams = (params: GrepToolParams) =>
      grepTool.build(params).getDescription();
    const srcApp = path.join('src', 'app');

    it.each<[string, GrepToolParams, string]>([
      [
        'should generate correct description with pattern only',
        { pattern: 'testPattern' },
        "'testPattern' in .",
      ],
      [
        'should generate correct description with pattern and glob',
        { pattern: 'testPattern', glob: '*.ts' },
        "'testPattern' in . (filter: '*.ts')",
      ],
      [
        'should indicate searching workspace directory when no path specified',
        { pattern: 'testPattern' },
        "'testPattern' in .",
      ],
      [
        'should use . for root path in description',
        { pattern: 'testPattern', path: '.' },
        "'testPattern' in .",
      ],
    ])('%s', (_title, params, expected) => {
      expect(describeParams(params)).toBe(expected);
    });

    it.each<[string, string | undefined, string]>([
      [
        'should generate correct description with pattern and path',
        undefined,
        `'testPattern' in ${srcApp}`,
      ],
      [
        'should generate correct description with pattern, glob, and path',
        '*.ts',
        `'testPattern' in ${srcApp} (filter: '*.ts')`,
      ],
    ])('%s', async (_title, filter, expected) => {
      await fs.mkdir(path.join(tempRootDir, srcApp), { recursive: true });
      const params: GrepToolParams = { pattern: 'testPattern', path: srcApp };
      if (filter) params.glob = filter;
      expect(describeParams(params)).toBe(expected);
    });

    // 【補足】プロジェクト外のパスは相対表記にせず、ホームを `~` に置き換えた絶対パスで表示する。
    it('should keep paths outside the project absolute (never project-relative)', () => {
      const outside = path.resolve(os.tmpdir());
      expect(describeParams({ pattern: 'testPattern', path: outside })).toBe(
        `'testPattern' in ${tildeifyPath(outside)}`,
      );
    });
  });

  // 【補足】getDefaultPermission: ワークスペース内のパスなら確認なしで許可（allow）、外なら利用者に確認（ask）する。
  // サンドボックス外のファイルを勝手に読ませないための権限管理。
  describe('getDefaultPermission', () => {
    it.each([
      ['should return allow for paths within workspace', 'sub', 'allow'],
      [
        'should return ask for tilde paths outside workspace',
        '~/outside-workspace',
        'ask',
      ],
    ])('%s', async (_title, dir, expected) => {
      const invocation = grepTool.build({ pattern: 'hello', path: dir });
      expect(await invocation.getDefaultPermission()).toBe(expected);
    });
  });

  // 【補足】limit パラメータと出力切り詰めの挙動を検証する。
  describe('Result limiting', () => {
    beforeEach(async () => {
      // Create many test files with matches to test limiting
      // 制限のテスト用に、マッチを含むテストファイルを多数作る
      for (let i = 1; i <= 30; i++) {
        await fs.writeFile(
          path.join(tempRootDir, `test${i}.txt`),
          `This is test file ${i} with the pattern testword in it.`,
        );
      }
    });

    // No limit shows every match; a limit above the match count truncates nothing.
    // limit 未指定ならすべてのマッチを表示し、マッチ数より大きい limit なら何も切り詰めない。
    it.each<[string, number | undefined]>([
      ['should show all results when no limit is specified', undefined],
      ['should not show truncation warning when all results fit', 50],
    ])('%s', async (_title, limit) => {
      const params: GrepToolParams = { pattern: 'testword' };
      if (limit !== undefined) params.limit = limit;
      const result = await run(params);

      expect(result.llmContent).toContain('Found 30 matches');
      expect(result.llmContent).not.toContain('truncated');
      expect(result.returnDisplay).toBe('Found 30 matches');
    });

    it('should respect custom limit parameter', async () => {
      const result = await run({ pattern: 'testword', limit: 5 });

      // Should find 30 total but limit to 5
      // 合計 30 件見つかるが、表示は 5 件に制限される
      expect(result.llmContent).toContain('Found 30 matches');
      expect(result.llmContent).toContain('25 lines truncated');
      expect(result.returnDisplay).toContain('Found 30 matches (truncated)');
    });

    it('should validate a positive limit parameter', () => {
      expect(
        grepTool.validateToolParams({ pattern: 'test', limit: 5 }),
      ).toBeNull();
    });

    it('should accept valid limit parameter', () => {
      for (const limit of [1, 50, 100]) {
        expect(
          grepTool.validateToolParams({ pattern: 'test', limit }),
        ).toBeNull();
      }
    });
  });
});

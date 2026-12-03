/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createToolFileStateCache,
  isFullFileRead,
} from '../utils/fileStateCache.js';
const fileReadState = createToolFileStateCache();
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ReadFileTool,
  readTextFileWithLimits,
  type ReadFileToolParams,
} from './read-file.js';
import { NotebookEditTool } from './notebook-edit.js';
import type { NotebookContent } from '../utils/notebook.js';
import { stripBOM } from '../utils/stripBom.js';
import { ToolErrorType } from './tool-error.js';
import path from 'node:path';
import { isSubpath } from '../utils/paths.js';
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { Config } from '../config/config.js';
import {
  initializeShellSession,
  runWithShellSession,
  runWithCwdOverride,
  setCwd,
} from '../utils/Shell.js';
import * as modelCapabilities from '../config/models.js';
import {
  emptySnapshotSource,
  testListedModel,
} from '../test-utils/listed-model.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { createJpegBuffer, createPngBuffer } from '../test-utils/index.js';
import { getPDFPageCount, extractPDFPages } from '../utils/pdf.js';
import { MAX_OUTPUT_SIZE, MAX_READ_TOKENS } from '../utils/constants.js';
import { discoverJitContext } from './jit-context.js';
import { READ_FILE_TIMEOUT_MS } from '../utils/readFileExecution.js';
import { partToString } from '../utils/partUtils.js';
import { StreamingToolExecutor } from './streaming-tool-executor.js';
import type { AnyDeclarativeTool } from './tools.js';
import { SIMPLE_SYSTEM_PROMPT_ENV } from '../prompts/bundle-resolver.js';

// 【補足】このファイルの役割: Read ツール（tools/read-file.ts の ReadFileTool）の総合的なユニットテスト。
// Read ツールは LLM がファイル内容を読むための最も基本的なツールで、次のような処理を担う:
// - テキスト: 行番号付きで返す。既定は先頭 2000 行、offset / limit で範囲指定。
//   大きすぎる場合はエラー、または設定により「部分表示（PARTIAL）」で途中まで返す
// - 画像・PDF・Jupyter ノートブック（.ipynb）: モデルが扱える形（画像データ等）に変換して返す
// - 相対パスはセッション（またはエージェント）の CWD を基準に解決し、見つからないときは似た名前の
//   ファイルを提案する
// - 読み込み結果は fileReadState（ファイル読み取り状態キャッシュ）に記録され、Edit / Write の
//   「先に読んだか」チェックや重複読み込み抑止（read-file-dedup.test.ts）に使われる
// - 読み込みの後、JIT コンテキスト探索（近くの AGENTS.md などの追加読み込み）を行う
// 冒頭の fileReadState は import の途中で作られている（並び順に意味はなく、全テストで共有するキャッシュ）。
// テストの大部分は一時ディレクトリに実ファイルを作って実際に読み込ませる方式で、
// リモート設定・JIT コンテキスト探索・PDF 処理だけをモックしている。

// 【補足】リモート設定（QCS）の値を返す getConfigValue をテストごとに差し替えられるようにするモック。
// vi.mock のファクトリから参照するため vi.hoisted() で先に作る。
const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
}));

vi.mock('../config-service/index.js', () => ({
  getConfigValue: mocks.getConfigValue,
}));

vi.mock('./jit-context.js', () => ({
  activateConditionalSkillsForPath: vi.fn(),
  discoverJitContext: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】PDF 処理は外部ツール（poppler）に依存するため、ページ数取得と画像抽出だけをモックする。
// ページ数は既定で null（不明）を返し、必要なテストで個別に値を設定する。
vi.mock('../utils/pdf.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/pdf.js')>();
  return {
    ...actual,
    getPDFPageCount: vi.fn().mockResolvedValue(null),
    extractPDFPages: vi.fn(),
  };
});

describe('ReadFileTool', () => {
  // 【補足】OPEN_READ_PARTIAL は「大きすぎる読み込みをエラーにせず部分表示で返す」機能を有効にする
  // 環境変数名。beforeEach で毎回未設定に戻し、必要なテストだけで有効化する。
  const openReadPartialEnv = 'OPEN_READ_PARTIAL';
  let tempRootDir: string;
  let tool: ReadFileTool;
  let mockConfigInstance: Config;
  const abortSignal = new AbortController().signal;

  beforeEach(async () => {
    mocks.getConfigValue.mockReset();
    vi.stubEnv(openReadPartialEnv, undefined);
    // Create a unique temporary root directory for each test run
    // （テストごとに一意の一時ルートディレクトリを作る）
    // 【補足】macOS では /tmp がシンボリックリンク（/private/tmp）なので、realpath で実体パスにしてから
    // 使う。そうしないとワークスペース内判定でパスが一致しなくなる。
    const realTmp = await fsp.realpath(os.tmpdir());
    tempRootDir = await fsp.mkdtemp(path.join(realTmp, 'read-file-tool-root-'));

    mockConfigInstance = {
      fileReadState,
      getTargetDir: () => tempRootDir,
      getActiveModel: () => 'gemini-2.5-pro',
      getWorkspaceContext: () => createMockWorkspaceContext(tempRootDir),
      storage: {
        getProjectTempDir: () => path.join(tempRootDir, '.temp'),
        getProjectMemoryTempDir: () =>
          path.join(tempRootDir, '.temp', 'memory'),
      },
      isInteractive: () => false,
      isAutoMemoryEnabled: () => false,
      isAutoMemoryUserScopeEnabled: () => false,
      getModelProviderManager: () => ({
        getModel: async (key: string) => testListedModel(key),
      }),
      isPathAllowed(this: Config, absolutePath: string): boolean {
        const workspaceContext = this.getWorkspaceContext();
        if (workspaceContext.isPathWithinWorkspace(absolutePath)) {
          return true;
        }

        const projectTempDir = this.storage.getProjectTempDir();
        return isSubpath(path.resolve(projectTempDir), absolutePath);
      },
      validatePathAccess(this: Config, absolutePath: string): string | null {
        if (this.isPathAllowed(absolutePath)) {
          return null;
        }

        const workspaceDirs = this.getWorkspaceContext().getDirectories();
        const projectTempDir = this.storage.getProjectTempDir();
        return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
      },
    } as unknown as Config;
    // 【補足】シェルセッション（セッションごとの CWD などの状態）を一時ディレクトリで初期化する。
    // 相対パスの解決はこの CWD が基準になる。
    initializeShellSession(mockConfigInstance, tempRootDir);
    tool = new ReadFileTool(mockConfigInstance);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fileReadState.clear();
    // Clean up the temporary root directory
    // （一時ルートディレクトリを削除する）
    if (fs.existsSync(tempRootDir)) {
      await fsp.rm(tempRootDir, { recursive: true, force: true });
    }
  });

  // 【補足】相対パスは build（引数解決）した時点のセッション CWD を基準に確定し、その後 CWD が
  // 変わっても同じファイルを読むこと、見つからない場合のエラーメッセージにも build 時の
  // CWD を表示することを確認する（モデルがどこを探したか分かるように）。
  it('reads relative paths from the session cwd and pins missing-file diagnostics to it', async () => {
    const child = path.join(tempRootDir, 'sub');
    await fsp.mkdir(child);
    await fsp.writeFile(path.join(tempRootDir, 'same.txt'), 'root content');
    await fsp.writeFile(path.join(child, 'same.txt'), 'child content');
    runWithShellSession(mockConfigInstance, () => setCwd(child));
    const invocation = tool.build({ file_path: 'same.txt' });
    const missing = tool.build({ file_path: 'missing.txt' });
    expect(invocation.toolLocations()).toEqual([
      { path: path.join(child, 'same.txt'), line: undefined },
    ]);
    runWithShellSession(mockConfigInstance, () => setCwd(tempRootDir));
    const result = await invocation.execute(abortSignal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('child content');
    expect((await missing.execute(abortSignal)).llmContent).toContain(
      `working directory is ${child}`,
    );
  });

  // 【補足】サブエージェント用の CWD 上書き（runWithCwdOverride）の中で作った呼び出しはその CWD を使い、
  // 外側（親セッション）の CWD には影響しないことを確認する。
  it('uses an agent cwd override without changing the owning session', async () => {
    const child = path.join(tempRootDir, 'agent');
    await fsp.mkdir(child);
    const invocation = runWithCwdOverride(child, () =>
      tool.build({ file_path: 'agent.txt' }),
    );
    expect(invocation.toolLocations()[0].path).toBe(
      path.join(child, 'agent.txt'),
    );
    expect(tool.build({ file_path: 'main.txt' }).toolLocations()[0].path).toBe(
      path.join(tempRootDir, 'main.txt'),
    );
  });

  // 超时必须释放调度、保持已有缓存，迟到的发现结果不能发布成功状态。
  // （中国語コメントの訳: タイムアウト時は (1) ツールスケジューラの順番待ちを解放し、(2) 既存の
  //  キャッシュを保持し、(3) 遅れて届いた探索結果で「成功」状態を記録してはならない）
  // 【補足】Read は READ_FILE_TIMEOUT_MS の制限時間付きで実行される。JIT コンテキスト探索が終わらない
  // ケースを「resolve されない Promise」で再現し、偽タイマーで制限時間まで進めて挙動を確認する。
  describe('execution deadline', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.mocked(discoverJitContext).mockResolvedValue(undefined);
    });

    // 【補足】手順:
    //   1. キャッシュに「以前読んだ状態（baseline）」を入れておく
    //   2. 探索開始を started() で通知し、終了は finishDiscovery() を呼ぶまで保留にする
    //   3. 制限時間を進めると READ_CONTENT_FAILURE で失敗し、キャッシュは baseline のまま
    //   4. その後に探索が完了しても、遅れて成功状態がキャッシュに書かれないことを確認する
    // `let x!: T` の `!` は「後で必ず代入される」とコンパイラに伝える確定代入アサーション。
    it.each(['execute', 'executeWithContext'] as const)(
      'bounds context discovery through %s without overwriting the baseline',
      async (entry) => {
        const filePath = path.join(tempRootDir, 'timeout.txt');
        await fsp.writeFile(filePath, 'new content');
        const baseline = {
          content: 'old content',
          timestamp: 1,
          offset: 1,
          limit: undefined,
        };
        fileReadState.set(filePath, baseline);
        const before = fileReadState.get(filePath);
        let finishDiscovery!: () => void;
        let started!: () => void;
        const discoveryStarted = new Promise<void>((resolve) => {
          started = resolve;
        });
        vi.mocked(discoverJitContext).mockImplementationOnce(() => {
          started();
          return new Promise<void>((resolve) => {
            finishDiscovery = resolve;
          });
        });
        vi.useFakeTimers();
        const invocation = tool.build({ file_path: filePath });
        const signal = new AbortController().signal;
        const pending =
          entry === 'execute'
            ? invocation.execute(signal)
            : invocation.executeWithContext!({
                signal,
                fileReadState,
                modelKey: 'gemini-2.5-pro',
              });
        await discoveryStarted;
        await vi.advanceTimersByTimeAsync(READ_FILE_TIMEOUT_MS);
        const result = await pending;
        expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.toolUseResult).toEqual(
          expect.objectContaining({
            errorType: ToolErrorType.READ_CONTENT_FAILURE,
          }),
        );
        expect(fileReadState.get(filePath)).toEqual(before);
        finishDiscovery();
        await vi.advanceTimersByTimeAsync(0);
        expect(fileReadState.get(filePath)).toEqual(before);
      },
    );

    // 【補足】ユーザーによる中断はタイムアウトとは区別し、中断理由（reason）をそのまま reject で返す。
    // 中断された読み込みはキャッシュに記録しない（モデルは内容を受け取っていないため）。
    it('preserves user cancellation during context discovery', async () => {
      const filePath = path.join(tempRootDir, 'cancel.txt');
      await fsp.writeFile(filePath, 'content');
      let started!: () => void;
      const discoveryStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.mocked(discoverJitContext).mockImplementationOnce(() => {
        started();
        return new Promise(() => {});
      });
      const parent = new AbortController();
      const pending = tool
        .build({ file_path: filePath })
        .execute(parent.signal);
      const reason = new Error('user cancelled');
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      await discoveryStarted;
      parent.abort(reason);
      expect(await outcome).toBe(reason);
      expect(fileReadState.has(filePath)).toBe(false);
    });

    // 【補足】StreamingToolExecutor（LLM のストリーミング応答中に届いたツール呼び出しを順に実行する
    // スケジューラ）での確認。並行実行できない（isConcurrencySafe: false）ツール 'next' は Read の
    // 完了を待つ。Read がハングしてもタイムアウトで結果を 1 件だけ返して順番を解放し、
    // 'next' が実行され、親の中断シグナルは発火せず、実行キューが空（isDrained）になることを確認する。
    it('releases a queued exclusive tool after Read times out', async () => {
      const filePath = path.join(tempRootDir, 'scheduler.txt');
      await fsp.writeFile(filePath, 'content');
      let started!: () => void;
      const discoveryStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.mocked(discoverJitContext).mockImplementationOnce(() => {
        started();
        return new Promise(() => {});
      });
      const executeNext = vi.fn().mockResolvedValue({
        llmContent: 'continued',
        returnDisplay: 'continued',
      });
      const next = {
        name: 'next',
        isConcurrencySafe: () => false,
        build: () => ({
          params: {},
          execute: executeNext,
          getDescription: () => 'next',
          toolLocations: () => [],
        }),
      } as unknown as AnyDeclarativeTool;
      const parent = new AbortController();
      const executor = new StreamingToolExecutor({
        parentSignal: parent.signal,
        resolveTool: (name) => (name === tool.name ? tool : next),
        executeTool: (invocation, _request, _tool, signal) =>
          invocation.execute(signal),
      });
      vi.useFakeTimers();
      executor.addTool({
        callId: 'read-timeout',
        name: tool.name,
        args: { file_path: filePath },
        prompt_id: 'turn',
      });
      executor.addTool({
        callId: 'after-timeout',
        name: 'next',
        args: {},
        prompt_id: 'turn',
      });
      executor.seal();
      const collect = (async () => {
        const results = [];
        for await (const result of executor.getRemainingResults())
          results.push(result);
        return results;
      })();
      await discoveryStarted;
      expect(executeNext).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(READ_FILE_TIMEOUT_MS);
      const results = await collect;
      expect(
        results.filter((result) => result.request.callId === 'read-timeout'),
      ).toHaveLength(1);
      expect(
        results.find((result) => result.request.callId === 'read-timeout')
          ?.result?.error?.type,
      ).toBe(ToolErrorType.READ_CONTENT_FAILURE);
      expect(
        results.find((result) => result.request.callId === 'after-timeout')
          ?.result?.llmContent,
      ).toBe('continued');
      expect(parent.signal.aborted).toBe(false);
      expect(executor.isDrained).toBe(true);
    });
  });

  // 【補足】build（引数検証と呼び出しオブジェクトの生成）のテスト。build は不正な引数なら例外を投げ、
  // 正しければ ToolInvocation（実行可能な呼び出し）を返す。相対パスはここで絶対パスに解決される。
  describe('build', () => {
    it('should return an invocation for valid params (absolute path within root)', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'test.txt'),
      };
      const result = tool.build(params);
      expect(typeof result).not.toBe('string');
    });

    it('should return an invocation for valid params (relative path within root)', () => {
      const params: ReadFileToolParams = {
        file_path: 'test.txt',
      };
      const result = tool.build(params);
      expect(typeof result).not.toBe('string');
      const invocation = result;
      expect(invocation.toolLocations()[0].path).toBe(
        path.join(tempRootDir, 'test.txt'),
      );
    });

    // skip: 现存失败
    // （スキップ: 既存の失敗。中国語コメントの訳）
    // 【補足】【推測】ワークスペース外のパス判定が build 時ではなく権限チェック側に移ったため、
    // build で例外を期待するこのテストは失敗するようになり無効化されている。
    it.skip('should throw error if path is outside root', () => {
      const params: ReadFileToolParams = {
        file_path: '/outside/root.txt',
      };
      expect(() => tool.build(params)).toThrow(/Path not in workspace/);
    });

    it('should allow access to files in project temp directory', () => {
      const tempDir = path.join(tempRootDir, '.temp');
      const params: ReadFileToolParams = {
        file_path: path.join(tempDir, 'temp-file.txt'),
      };
      const result = tool.build(params);
      expect(typeof result).not.toBe('string');
    });

    // skip: 现存失败
    // （スキップ: 既存の失敗）
    it.skip('should show temp directory in error message when path is outside workspace and temp dir', () => {
      const params: ReadFileToolParams = {
        file_path: '/completely/outside/path.txt',
      };
      expect(() => tool.build(params)).toThrow(/Path not in workspace/);
    });

    it('should throw error if path is empty', () => {
      const params: ReadFileToolParams = {
        file_path: '',
      };
      expect(() => tool.build(params)).toThrow(
        /The 'file_path' parameter must be non-empty./,
      );
    });

    it('should throw error if offset is negative', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'test.txt'),
        offset: -1,
      };
      expect(() => tool.build(params)).toThrow(
        'offset must be a non-negative integer',
      );
    });

    it('should throw error if limit is less than 1', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'test.txt'),
        limit: 0,
      };
      expect(() => tool.build(params)).toThrow(
        'limit must be a positive integer',
      );
    });
  });

  // 【補足】getDescription は UI に表示する短い説明（作業ディレクトリからの相対パス）を返す。
  // 深いパスは "..." で省略し、"a/../a" のような正規化されていないパスも整えて表示する。
  describe('getDescription', () => {
    it('should return relative path without ranges', () => {
      const subDir = path.join(tempRootDir, 'sub', 'dir');
      const params: ReadFileToolParams = {
        file_path: path.join(subDir, 'file.txt'),
      };
      const invocation = tool.build(params);
      expect(typeof invocation).not.toBe('string');
      expect(invocation.getDescription()).toBe(
        path.join('sub', 'dir', 'file.txt'),
      );
    });

    it('should return shortened path when file path is deep', () => {
      const deepPath = path.join(
        tempRootDir,
        'very',
        'deep',
        'directory',
        'structure',
        'that',
        'exceeds',
        'the',
        'normal',
        'limit',
        'file.txt',
      );
      const params: ReadFileToolParams = { file_path: deepPath };
      const invocation = tool.build(params);
      expect(typeof invocation).not.toBe('string');
      const desc = invocation.getDescription();
      expect(desc).toContain('...');
      expect(desc).toContain('file.txt');
    });

    it('should handle non-normalized file paths correctly', () => {
      const subDir = path.join(tempRootDir, 'sub', 'dir');
      const params: ReadFileToolParams = {
        file_path: path.join(subDir, '..', 'dir', 'file.txt'),
      };
      const invocation = tool.build(params);
      expect(typeof invocation).not.toBe('string');
      expect(invocation.getDescription()).toBe(
        path.join('sub', 'dir', 'file.txt'),
      );
    });

    it('should return . if path is the root directory', () => {
      const params: ReadFileToolParams = { file_path: tempRootDir };
      const invocation = tool.build(params);
      expect(typeof invocation).not.toBe('string');
      expect(invocation.getDescription()).toBe('.');
    });
  });

  // 【補足】実行（execute）のテスト。テキスト・大きなファイル・部分表示・画像・PDF・SVG・空ファイル
  // などファイル種別ごとの読み込み結果を確認する。
  describe('execute', () => {
    // 【補足】UTF-8 でないファイル（ここでは GBK のバイト列）を読んだときは、offset がファイル末尾を
    // 超えて内容が空でも「UTF-8 ではない。Edit/Write は拒否するので、エンコーディングを保つシェル
    // コマンドで変更するか、UTF-8 への変換をユーザーに確認せよ」という注記をモデルに付ける。
    it('includes the non-UTF-8 note when the offset is beyond the file end', async () => {
      const filePath = path.join(tempRootDir, 'legacy.cs');
      await fsp.writeFile(
        filePath,
        Buffer.from([0xcb, 0xa2, 0xd0, 0xc2, 0x0a]),
      );

      const result = await tool
        .build({ file_path: filePath, offset: 10, limit: 1 })
        .execute(new AbortController().signal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain(
        'shorter than the provided offset (10)',
      );
      expect(result.llmContent).toContain(
        '\n\n[This file is not valid UTF-8: it uses a legacy encoding such as Windows-1252, Shift-JIS or GBK, or it is binary. Its undecodable bytes show above as U+FFFD. Edit and Write will refuse it: change it with a shell command that keeps its encoding, or ask the user whether to convert it to UTF-8.]',
      );
    });

    it('should successfully read a file with a relative path', async () => {
      const filePath = path.join(tempRootDir, 'textfile.txt');
      const fileContent = 'This is a test file.';
      await fsp.writeFile(filePath, fileContent, 'utf-8');
      const params: ReadFileToolParams = { file_path: 'textfile.txt' };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      // Output now includes line numbers
      // （出力には行番号が付く。形式は "行番号<TAB>内容"。Edit ツールで正確な位置を指定させるため）
      expect(result.llmContent).toContain('1\tThis is a test file.');
      expect(result.returnDisplay).toBe('');
    });

    it('should return error if file does not exist', async () => {
      const filePath = path.join(tempRootDir, 'nonexistent.txt');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
      expect(result.llmContent).toContain('File does not exist');
      expect(result.returnDisplay).toBe('File not found.');
      expect(result.toolUseResult).toEqual({
        errorType: ToolErrorType.FILE_NOT_FOUND,
      });
    });

    it('should suggest similar file when text file not found but similar exists', async () => {
      // Create a file with the same basename but different extension
      // （拡張子だけが違う同名ファイルを作る）
      // 【補足】以下 3 つのテストは、存在しないファイルを要求されたとき「同じベース名で拡張子違いの
      // ファイル」を候補として提案することを確認する（モデルの拡張子の思い違いを自己修正させるため）。
      const existingFile = path.join(tempRootDir, 'myfile.js');
      await fsp.writeFile(existingFile, 'content', 'utf-8');

      const filePath = path.join(tempRootDir, 'myfile.txt');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
      expect(result.llmContent).toContain('Did you mean');
      expect(result.llmContent).toContain('myfile.js');
    });

    it('should suggest similar file when image file not found but similar exists', async () => {
      // Create a .jpg file, then request a .png with the same basename
      // （.jpg ファイルを作り、同じベース名の .png を要求する）
      const existingFile = path.join(tempRootDir, 'screenshot.jpg');
      await fsp.writeFile(existingFile, 'fake-image', 'utf-8');

      const filePath = path.join(tempRootDir, 'screenshot.png');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
      expect(result.llmContent).toContain('Did you mean');
      expect(result.llmContent).toContain('screenshot.jpg');
    });

    it('should suggest similar file when notebook file not found but similar exists', async () => {
      // Create a .py file, then request a .ipynb with the same basename
      // （.py ファイルを作り、同じベース名の .ipynb を要求する）
      const existingFile = path.join(tempRootDir, 'analysis.py');
      await fsp.writeFile(existingFile, 'content', 'utf-8');

      const filePath = path.join(tempRootDir, 'analysis.ipynb');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
      expect(result.llmContent).toContain('Did you mean');
      expect(result.llmContent).toContain('analysis.py');
    });

    it('should return FILE_NOT_FOUND for non-existent image without suggestion', async () => {
      const filePath = path.join(tempRootDir, 'nonexistent.png');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
      expect(result.llmContent).toContain('File does not exist');
    });

    it('should return success result for a text file', async () => {
      const filePath = path.join(tempRootDir, 'textfile.txt');
      const fileContent = 'This is a test file.';
      await fsp.writeFile(filePath, fileContent, 'utf-8');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain('1\tThis is a test file.');
      expect(result.returnDisplay).toBe('');
    });

    // 【補足】既定の読み込み上限 2000 行の境界値テスト（1999 / 2000 / 2001 / 3000 行）。
    // 2000 行を超えると先頭 2000 行だけを返し、キャッシュに部分表示（isPartialView）と記録し、
    // 「次のページは offset=2001 で読め。このページだけで答えるな」という案内をモデルに付ける。
    // キャッシュの content が '' なのは、大きめの本文はメモリ節約のため保持しないため。
    it.each([1999, 2000, 2001, 3000])(
      'reads at most 2000 of %i lines by default and preserves completeness',
      async (totalLines) => {
        const filePath = path.join(tempRootDir, 'default-limit.txt');
        const lines = Array.from(
          { length: totalLines },
          (_, i) => `line ${i + 1}`,
        );
        await fsp.writeFile(filePath, lines.join('\n'));

        const result = await tool
          .build({ file_path: filePath })
          .execute(abortSignal);

        expect(result.error).toBeUndefined();
        expect(result.toolUseResult).toMatchObject({
          type: 'text',
          file: {
            content: lines.slice(0, 2000).join('\n'),
            numLines: Math.min(totalLines, 2000),
            startLine: 1,
            totalLines,
          },
        });
        const state = fileReadState.get(filePath)!;
        expect(state.content).toBe('');
        expect(isFullFileRead(state)).toBe(totalLines <= 2000);
        if (totalLines > 2000) {
          expect(state).toMatchObject({ limit: 2000, isPartialView: true });
          expect(result.llmContent).toContain(
            'Call Read with offset=2001 limit=2000 for the next page, or Grep to find a specific section.',
          );
          expect(result.llmContent).toContain('Do NOT answer from this page alone');
        } else {
          expect(state.limit).toBeUndefined();
          expect(result.llmContent).not.toContain('for the next page');
        }
      },
    );

    // 【補足】offset だけ指定した場合も limit は既定の 2000 行になり、続きのページの案内が付く。
    it('continues with another 2000 lines when only offset is provided', async () => {
      const filePath = path.join(tempRootDir, 'default-continuation.txt');
      const lines = Array.from({ length: 4500 }, (_, i) => `line ${i + 1}`);
      await fsp.writeFile(filePath, lines.join('\n'));

      const result = await tool
        .build({ file_path: filePath, offset: 2001 })
        .execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.toolUseResult).toMatchObject({
        type: 'text',
        file: {
          content: lines.slice(2000, 4000).join('\n'),
          numLines: 2000,
          startLine: 2001,
          totalLines: 4500,
        },
      });
      expect(result.llmContent).toContain(
        'Call Read with offset=4001 limit=2000 for the next page, or Grep to find a specific section.',
      );
      expect(fileReadState.get(filePath)).toMatchObject({
        offset: 2001,
        limit: 2000,
        isPartialView: true,
      });
      expect(isFullFileRead(fileReadState.get(filePath)!)).toBe(false);
    });

    it.each([3, 2500])(
      'honors an explicit limit of %i instead of the default',
      async (limit) => {
        const filePath = path.join(tempRootDir, 'explicit-limit.txt');
        const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`);
        await fsp.writeFile(filePath, lines.join('\n'));

        const result = await tool
          .build({ file_path: filePath, limit })
          .execute(abortSignal);

        expect(result.error).toBeUndefined();
        expect(result.toolUseResult).toMatchObject({
          type: 'text',
          file: {
            content: lines.slice(0, limit).join('\n'),
            numLines: limit,
            totalLines: 3000,
          },
        });
        expect(fileReadState.get(filePath)?.limit).toBe(limit);
      },
    );

    it('should return error if path is a directory', async () => {
      const dirPath = path.join(tempRootDir, 'directory');
      await fsp.mkdir(dirPath);
      const params: ReadFileToolParams = { file_path: dirPath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain('EISDIR');
      expect(result.error).toBeDefined();
    });

    it('should return error for a file that is too large', async () => {
      const filePath = path.join(tempRootDir, 'largefile.txt');
      // Content exceeding MAX_OUTPUT_SIZE (256KB)
      // （MAX_OUTPUT_SIZE（256KB）を超える内容。1 行しかないので行数制限では切れず、サイズ超過エラーになる）
      const largeContent = 'x'.repeat(300 * 1024);
      await fsp.writeFile(filePath, largeContent, 'utf-8');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result).toHaveProperty('error');
      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.error?.message).toContain('exceeds maximum allowed size');
    });

    // 【補足】ここから「部分表示（PARTIAL view）」機能のテスト群。サイズやトークン数の上限を超える読み込みを
    // エラーにせず、収まる範囲の完全な行だけを返して続きの offset を案内する機能。
    // 有効化の経路は 2 つ: リモート設定（QCS）による段階的リリース（gray = グレーリリース、一部ユーザーから
    // 順に有効化する方式）と、環境変数 OPEN_READ_PARTIAL。このテストは
    // (1) 対話モード + QCS 有効 → 部分表示、(2) QCS 無効 → エラー、
    // (3) 環境変数で明示的に '0'（無効）→ QCS 有効でもエラー、の順に確認する。
    it('applies the live gray rule to oversized reads', async () => {
      mockConfigInstance.isInteractive = () => true;
      mocks.getConfigValue.mockReturnValue({ enabled: true });
      const filePath = path.join(tempRootDir, 'gray.txt');
      await fsp.writeFile(filePath, ('x'.repeat(200) + '\n').repeat(3000));
      const first = await tool.build({ file_path: filePath })
        .executeWithContext!({ signal: abortSignal });
      expect(first.error).toBeUndefined();
      expect(first.llmContent).toContain('PARTIAL view');

      mocks.getConfigValue.mockReturnValue({ enabled: false });
      const second = await tool.build({ file_path: filePath })
        .executeWithContext!({ signal: abortSignal });
      expect(second.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);

      mocks.getConfigValue.mockReturnValue({ enabled: true });
      vi.stubEnv(openReadPartialEnv, '0');
      const manual = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);
      expect(manual.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
    });

    // 【補足】QCS による自動の部分表示はメインエージェントのツール呼び出しだけが対象。
    // コンテキストなしの execute（bare）、サブエージェント（child）、ワークフロー内部実行（internal）
    // では従来どおりサイズ超過エラーになることを確認する。
    it.each(['bare', 'child', 'internal'] as const)(
      'does not auto-PARTIAL %s execution',
      async (entry) => {
        mockConfigInstance.isInteractive = () => true;
        mocks.getConfigValue.mockReturnValue({ enabled: true });
        const filePath = path.join(tempRootDir, 'non-main-gray.txt');
        await fsp.writeFile(filePath, ('x'.repeat(100) + '\n').repeat(3000));
        const invocation = tool.build({ file_path: filePath });
        const result =
          entry === 'bare'
            ? await invocation.execute(abortSignal)
            : await invocation.executeWithContext!({
                signal: abortSignal,
                ...(entry === 'child'
                  ? { agentId: 'child-agent' }
                  : {
                      internalExecutionOwner: {
                        kind: 'workflow-agent' as const,
                        suppressMainSessionNotification: true as const,
                        disableShellAutoBackground: true as const,
                      },
                    }),
              });
        expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      },
    );

    // 【補足】以下、環境変数 OPEN_READ_PARTIAL による部分表示のルールを 1 つずつ確認する:
    // - 未設定なら従来どおりサイズ超過エラー
    // - 有効なら「先頭から、limit 未指定」の読み込みだけを自動で部分表示にする。続きの offset と
    //   同じ行数の limit を案内し、その案内どおりに続きが読めることも確認する
    // - offset が 2 以降（途中から）の読み込みや、部分表示の続きを limit なしで読む場合は自動部分表示にしない
    //   （モデルが範囲を意識して読んでいるので、黙って切り詰めず明確なエラーにする）
    // - 判定は「今回の引数の形」で行い、過去の読み込み履歴には依存しない
    // - バイト数ではなくトークン数（文字数 / 4 で概算）の上限だけ超える場合も部分表示にする
    // - offset と limit を明示して要求した範囲が上限を超える場合は、ハードエラーのまま
    it('keeps an oversized default range as an error when OPEN_READ_PARTIAL is absent', async () => {
      const filePath = path.join(tempRootDir, 'large-default-off.txt');
      const content = Array.from(
        { length: 3000 },
        (_, index) => `${index.toString().padStart(4, '0')} ${'x'.repeat(95)}`,
      ).join('\n');
      expect(Buffer.byteLength(content)).toBeGreaterThan(MAX_OUTPUT_SIZE);
      await fsp.writeFile(filePath, content, 'utf-8');

      const result = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);

      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).not.toContain('PARTIAL view');
    });

    it('returns a complete-line PARTIAL view with an accurate continuation offset when enabled', async () => {
      vi.stubEnv(openReadPartialEnv, '1');
      const filePath = path.join(tempRootDir, 'large-partial.txt');
      const content = Array.from(
        { length: 3000 },
        (_, index) => `${index.toString().padStart(4, '0')} ${'x'.repeat(95)}`,
      ).join('\n');
      await fsp.writeFile(filePath, content, 'utf-8');

      const result = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('PARTIAL view');
      const fileResult = result.toolUseResult as {
        file: { numLines: number; totalLines: number };
      };
      const nextOffset = fileResult.file.numLines + 1;
      expect(result.llmContent).toContain(
        `Call Read with offset=${nextOffset} limit=${fileResult.file.numLines} for the next page, or Grep to find a specific section.`,
      );
      expect(result.llmContent).toContain(
        'Do NOT answer from this page alone if the answer may be further in the file.',
      );
      expect(fileResult.file.numLines).toBeLessThan(fileResult.file.totalLines);
      expect(fileReadState.get(filePath)?.isPartialView).toBe(true);

      const continuation = await tool
        .build({ file_path: filePath, offset: nextOffset, limit: 1 })
        .execute(abortSignal);
      expect(continuation.error).toBeUndefined();
      expect(continuation.llmContent).toContain(
        `${nextOffset}\t${(nextOffset - 1).toString().padStart(4, '0')}`,
      );
    });

    it('does not auto-PARTIAL a default range that starts after the first line', async () => {
      vi.stubEnv(openReadPartialEnv, '1');
      const filePath = path.join(tempRootDir, 'large-later-offset.txt');
      const content = Array.from(
        { length: 3000 },
        (_, index) => `${index.toString().padStart(4, '0')} ${'x'.repeat(95)}`,
      ).join('\n');
      await fsp.writeFile(filePath, content, 'utf-8');

      const result = await tool
        .build({ file_path: filePath, offset: 2 })
        .execute(abortSignal);

      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).not.toContain('PARTIAL view');
    });

    it('does not auto-PARTIAL a token-heavy default range after the first line', async () => {
      vi.stubEnv(openReadPartialEnv, '1');
      const filePath = path.join(tempRootDir, 'token-later-offset.txt');
      const content = Array.from(
        { length: 1500 },
        (_, index) => `${index.toString().padStart(4, '0')} ${'t'.repeat(95)}`,
      ).join('\n');
      expect(Buffer.byteLength(content)).toBeLessThan(MAX_OUTPUT_SIZE);
      expect(Math.ceil(content.length / 4)).toBeGreaterThan(MAX_READ_TOKENS);
      await fsp.writeFile(filePath, content, 'utf-8');

      const result = await tool
        .build({ file_path: filePath, offset: 2 })
        .execute(abortSignal);

      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.error?.message).toContain('exceeds maximum allowed tokens');
      expect(result.llmContent).not.toContain('PARTIAL view');
    });

    it('uses the request shape rather than read history for a from-start PARTIAL view', async () => {
      vi.stubEnv(openReadPartialEnv, '1');
      const filePath = path.join(tempRootDir, 'large-reread.txt');
      const content = Array.from(
        { length: 3000 },
        (_, index) => `${index.toString().padStart(4, '0')} ${'x'.repeat(95)}`,
      ).join('\n');
      await fsp.writeFile(filePath, content, 'utf-8');

      const initialRange = await tool
        .build({ file_path: filePath, offset: 1, limit: 1 })
        .execute(abortSignal);
      expect(initialRange.error).toBeUndefined();

      const result = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('PARTIAL view');
    });

    it('does not auto-PARTIAL a continuation that omits limit after a PARTIAL view', async () => {
      vi.stubEnv(openReadPartialEnv, '1');
      const filePath = path.join(tempRootDir, 'large-partial-continuation.txt');
      const content = Array.from(
        { length: 3000 },
        (_, index) => `${index.toString().padStart(4, '0')} ${'x'.repeat(95)}`,
      ).join('\n');
      await fsp.writeFile(filePath, content, 'utf-8');

      const first = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);
      const fileResult = first.toolUseResult as {
        file: { numLines: number };
      };
      const nextOffset = fileResult.file.numLines + 1;

      const result = await tool
        .build({ file_path: filePath, offset: nextOffset })
        .execute(abortSignal);

      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).not.toContain('PARTIAL view');
    });

    it('returns a PARTIAL view when only the token budget is exceeded', async () => {
      vi.stubEnv(openReadPartialEnv, '1');
      const filePath = path.join(tempRootDir, 'token-partial.txt');
      const content = Array.from(
        { length: 1500 },
        (_, index) => `${index.toString().padStart(4, '0')} ${'t'.repeat(95)}`,
      ).join('\n');
      expect(Buffer.byteLength(content)).toBeLessThan(MAX_OUTPUT_SIZE);
      expect(Math.ceil(content.length / 4)).toBeGreaterThan(MAX_READ_TOKENS);
      await fsp.writeFile(filePath, content, 'utf-8');

      const result = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('token budget');
      expect(result.llmContent).toContain('PARTIAL view');
    });

    // 【補足】readTextFileWithLimits() を直接呼ぶテスト。中国語と英字が混ざった行でも、トークン上限
    // （ここでは 10）に収まる「完全な行」だけを返し、行の途中で切らないことを確認する。
    // 1 行 "中文ab" は約 3 トークンと見積もられ、3 行で上限に達する（全体 5 行で 14 トークン）。
    it('fits complete mixed-language lines inside the partial read token allowance', async () => {
      const filePath = path.join(tempRootDir, 'mixed.txt');
      const line = '中文ab';
      await fsp.writeFile(filePath, Array<string>(5).fill(line).join('\n'));
      const result = await readTextFileWithLimits(filePath, 'txt', {
        maxTokens: 10,
        allowAutoPartial: true,
      });
      expect(result).toMatchObject({
        originalTokens: 14,
        content: [line, line, line].join('\n'),
        lineCount: 3,
        truncatedByTokens: true,
      });
    });

    it('preserves the hard token error for an explicitly requested oversized range', async () => {
      vi.stubEnv(openReadPartialEnv, '1');
      const filePath = path.join(tempRootDir, 'explicit-token-limit.txt');
      await fsp.writeFile(
        filePath,
        `${'x'.repeat(MAX_READ_TOKENS * 4 + 1)}\nsecond`,
        'utf-8',
      );

      const result = await tool
        .build({ file_path: filePath, offset: 1, limit: 1 })
        .execute(abortSignal);

      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.error?.message).toContain('exceeds maximum allowed tokens');
      expect(result.llmContent).not.toContain('PARTIAL view');
    });

    it('should handle text file with lines exceeding maximum length without truncation', async () => {
      const filePath = path.join(tempRootDir, 'longlines.txt');
      const longLine = 'a'.repeat(2500);
      const fileContent = `Short line\n${longLine}\nAnother short line`;
      await fsp.writeFile(filePath, fileContent, 'utf-8');
      const params: ReadFileToolParams = { file_path: filePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      const content = result.llmContent as string;
      // Long lines are NOT truncated
      // （長い行は切り詰められない）
      expect(content).not.toContain('...(truncated)');
      // Line numbers are present
      // （行番号が付いている）
      expect(content).toContain('1\tShort line');
      expect(content).toContain(`2\t${longLine}`);
      expect(content).toContain('3\tAnother short line');
    });

    // 【補足】画像を読めるかどうかの判定（ホスト画像読み込みの能力ゲート）のテスト。
    // 画像を送っても、モデルが画像入力（vision、is_vl）に対応していなければ意味がないため、
    // 呼び出し時に渡されたモデル情報（modelEntry）で判定する。確認点:
    // - hostImageRead（ホストアプリがプログラム的に画像を読む）の場合、modelEntry が vision 対応のときだけ画像を返す。
    //   モデル情報が無い・キー（modelKey）しか無い場合は安全側に倒して「画像非対応」とする
    // - 従来の通常 Read（モデル情報なし）は従来どおり画像を返す
    // - どの場合もモデル情報の動的な問い合わせ（getModel）はしない（呼び出し時に確定した情報だけを使う）
    it.each([
      {
        scenario: 'vision Model without a key',
        modelEntry: testListedModel('selected-vision', { is_vl: true }),
        modelKey: undefined,
        hostImageRead: true,
        visible: true,
      },
      {
        scenario: 'nonvision Model without a key',
        modelEntry: testListedModel('selected-text', { is_vl: false }),
        modelKey: undefined,
        hostImageRead: true,
        visible: false,
      },
      {
        scenario: 'missing Model without a key',
        modelEntry: undefined,
        modelKey: undefined,
        hostImageRead: true,
        visible: false,
      },
      {
        scenario: 'only a key without a captured Model',
        modelEntry: undefined,
        modelKey: 'selected-vision',
        hostImageRead: true,
        visible: false,
      },
      {
        scenario: 'legacy ordinary Read without a Model',
        modelEntry: undefined,
        modelKey: undefined,
        hostImageRead: false,
        visible: true,
      },
    ])(
      'keeps the host-image capability gate for $scenario',
      async ({ modelEntry, modelKey, hostImageRead, visible }) => {
        const imagePath = path.join(tempRootDir, 'host-capability.png');
        await fsp.writeFile(imagePath, await createPngBuffer(16, 16));
        const getModel = vi.fn(() => {
          throw new Error('No dynamic model lookup is allowed');
        });
        Object.assign(mockConfigInstance, {
          getModel: () => undefined,
          getModelProviderManager: () => ({ getModel }),
        });
        const result = await tool.build({ file_path: imagePath })
          .executeWithContext!({
          signal: abortSignal,
          resultConsumption: hostImageRead ? 'programmatic' : 'model',
          hostImageRead,
          modelKey,
          modelEntry,
        });
        if (visible)
          expect(result.toolUseResult).toMatchObject({
            type: 'image',
            file: { type: 'image/png' },
          });
        else {
          expect(result.llmContent).toContain(
            'does not support reading image files',
          );
          expect(result.toolUseResult).toBeUndefined();
        }
        expect(getModel).not.toHaveBeenCalled();
      },
    );

    // 【補足】プログラム消費（resultConsumption: 'programmatic'）の通常 Read はテキスト専用。
    // hostImageRead を指定しない限り、画像・PDF・ノートブックは読まずにエラーにする。
    it.each(['png', 'pdf', 'ipynb'])(
      'keeps ordinary programmatic Read text-only for %s',
      async (extension) => {
        const filePath = path.join(tempRootDir, `ordinary.${extension}`);
        await fsp.writeFile(filePath, 'This binary path must not be read');
        const result = await tool.build({ file_path: filePath })
          .executeWithContext!({
          signal: abortSignal,
          resultConsumption: 'programmatic',
          modelEntry: testListedModel('selected-vision', { is_vl: true }),
        });
        expect(result.error?.message).toBe(
          'Programmatic Read supports text files only',
        );
        expect(result.llmContent).toBe(
          'Programmatic Read supports text files only',
        );
      },
    );

    // 【補足】画像の基本動作: llmContent は Gemini API 形式の Part（inlineData に base64 データと MIME タイプ）
    // の配列になり、モデルに画像として渡される。UI 表示はサイズだけ、構造化結果には寸法も入る。
    it('should handle image file and return appropriate content', async () => {
      const imagePath = path.join(tempRootDir, 'image.png');
      const imageBuffer = await createPngBuffer(16, 16);
      await fsp.writeFile(imagePath, imageBuffer);
      const params: ReadFileToolParams = { file_path: imagePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toEqual([
        {
          inlineData: {
            data: imageBuffer.toString('base64'),
            mimeType: 'image/png',
          },
        },
      ]);
      expect(result.returnDisplay).toBe(
        `Read image (${Math.round(imageBuffer.length / 1024)}KB)`,
      );
      expect(result.newMessages).toBeUndefined();
      expect(result.toolUseResult).toEqual({
        type: 'image',
        file: {
          base64: imageBuffer.toString('base64'),
          type: 'image/png',
          originalSize: imageBuffer.length,
          dimensions: {
            originalWidth: 16,
            originalHeight: 16,
            displayWidth: 16,
            displayHeight: 16,
          },
        },
      });
    });

    it('rejects an image whose container metadata is readable but pixel data is truncated', async () => {
      const imagePath = path.join(tempRootDir, 'truncated.jpg');
      const completeJpeg = await createJpegBuffer(10, 10);
      const scanMarker = completeJpeg.indexOf(Buffer.from([0xff, 0xda]));
      expect(scanMarker).toBeGreaterThan(0);
      // Keep dimensions and the scan header, but remove the pixel entropy data.
      // Dropping only EOI leaves every pixel decodable with tolerant decoders.
      //
      // 日本語
      // 画像の寸法とスキャンヘッダー（SOS: 0xFFDA）は残し、画素のエントロピー符号化データだけを取り除く。
      // 末尾の EOI（終了マーカー）を消すだけだと、寛容なデコーダーなら全画素を復元できてしまうため。
      // 【補足】メタデータだけ見て「正常な画像」と判定せず、実際にデコードできない壊れた画像は
      // モデルに送らずエラーにすることを確認する（API 側で画像エラーになり会話が壊れるのを防ぐ）。
      const entropyStart =
        scanMarker + 2 + completeJpeg.readUInt16BE(scanMarker + 2);
      await fsp.writeFile(imagePath, completeJpeg.subarray(0, entropyStart));

      const result = await tool
        .build({ file_path: imagePath })
        .execute(abortSignal);

      expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
      expect(result.error?.message).toContain(
        'Invalid or unsupported image data',
      );
    });

    // 【補足】以下 2 つは「画像データをローカルに保つ」ことの確認。カタログ登録モデルでも
    // カスタムプロバイダー（local/vision など）のモデルでも、自動ルーティング（auto）やサブエージェントでも、
    // 画像は base64 のまま llmContent に入れ、外部アップロード用の URL（file.url）には変換しない。
    // 補助的なユーザーメッセージ（newMessages）として別送もしない。
    it.each(['catalog-model', 'local/vision'])(
      'keeps Core image reads local with configured model %s',
      async (configuredModel) => {
        Object.assign(mockConfigInstance, {
          getModel: () => configuredModel,
          getCustomProviderRegistry: () => ({
            isCustomProviderModel: (model: string) => model === 'local/vision',
          }),
        });
        vi.spyOn(
          modelCapabilities,
          'isVisionSupportedModel',
        ).mockImplementation((model) => model?.key === 'catalog-model');
        const imagePath = path.join(tempRootDir, 'uploaded.png');
        const imageBuffer = await createPngBuffer(16, 16);
        await fsp.writeFile(imagePath, imageBuffer);

        const invocation = tool.build({ file_path: imagePath });
        const result =
          configuredModel === 'catalog-model'
            ? await invocation.execute(abortSignal)
            : await invocation.executeWithContext!({
                signal: abortSignal,
                modelKey: 'catalog-model',
              });
        expect(result.toolUseResult).toEqual({
          type: 'image',
          file: {
            base64: imageBuffer.toString('base64'),
            type: 'image/png',
            originalSize: imageBuffer.length,
            dimensions: {
              originalWidth: 16,
              originalHeight: 16,
              displayWidth: 16,
              displayHeight: 16,
            },
          },
        });
        expect(result.llmContent).toEqual([
          {
            inlineData: {
              data: imageBuffer.toString('base64'),
              mimeType: 'image/png',
            },
          },
        ]);
        expect(result.newMessages).toBeUndefined();
      },
    );

    it.each([
      {
        scenario: 'direct custom model',
        configuredModel: 'local/vision',
        modelKey: undefined,
        inactive: false,
      },
      {
        scenario: 'auto routed to a custom model',
        configuredModel: 'auto',
        modelKey: 'local/vision',
        inactive: false,
      },
      {
        scenario: 'custom subagent with a catalog default',
        configuredModel: 'catalog-model',
        modelKey: 'local/vision',
        inactive: false,
      },
      {
        scenario: 'configured but inactive custom model',
        configuredModel: 'local/vision',
        modelKey: undefined,
        inactive: true,
      },
      {
        scenario: 'unresolved auto model',
        configuredModel: 'auto',
        modelKey: undefined,
        inactive: false,
      },
      {
        scenario: 'missing model identity',
        configuredModel: undefined,
        modelKey: undefined,
        inactive: false,
      },
    ])(
      'keeps image data local for $scenario',
      async ({ configuredModel, modelKey, inactive }) => {
        Object.assign(mockConfigInstance, {
          getModel: () => configuredModel,
          getCustomProviderRegistry: () => ({
            isCustomProviderModel: (model: string) =>
              !inactive && model === 'local/vision',
          }),
          isConfiguredCustomProviderModelKey: (model: string) =>
            inactive && model === 'local/vision',
        });
        vi.spyOn(
          modelCapabilities,
          'isVisionSupportedModel',
        ).mockImplementation(
          (model) => model?.key === (modelKey ?? configuredModel),
        );
        const imageBuffer = await createPngBuffer(16, 16);
        const imagePath = path.join(tempRootDir, 'local.png');
        await fsp.writeFile(imagePath, imageBuffer);
        const invocation = tool.build({ file_path: imagePath });
        const result =
          modelKey === undefined
            ? await invocation.execute(abortSignal)
            : await invocation.executeWithContext!({
                signal: abortSignal,
                modelKey,
              });
        expect(result.llmContent).toEqual([
          {
            inlineData: {
              data: imageBuffer.toString('base64'),
              mimeType: 'image/png',
            },
          },
        ]);
        expect(result.toolUseResult).toMatchObject({
          type: 'image',
          file: { base64: imageBuffer.toString('base64'), type: 'image/png' },
        });
        expect(
          (result.toolUseResult as { file: object }).file,
        ).not.toHaveProperty('url');
      },
    );

    it('should keep image bytes in llmContent instead of a supplementary user message', async () => {
      const imagePath = path.join(tempRootDir, 'helper-regression.png');
      const imageBuffer = await createPngBuffer(16, 16);
      await fsp.writeFile(imagePath, imageBuffer);
      const invocation = tool.build({ file_path: imagePath });

      const result = await invocation.execute(abortSignal);

      expect(result.llmContent).toEqual([
        {
          inlineData: {
            data: imageBuffer.toString('base64'),
            mimeType: 'image/png',
          },
        },
      ]);
      expect(result.newMessages).toBeUndefined();
    });

    // 【補足】画像はテキスト用のトークン上限（MAX_READ_TOKENS）で縮小・圧縮しない。メディアとしての
    // 上限内なら元のバイト列のまま送ることを、900x900 の画像で確認する（細部が読めなくなるのを防ぐ）。
    it('does not compress image reads to the text token budget when the image fits media limits', async () => {
      const imagePath = path.join(tempRootDir, 'detail.png');
      const imageBuffer = await createPngBuffer(900, 900);
      const originalBase64 = imageBuffer.toString('base64');
      await fsp.writeFile(imagePath, imageBuffer);

      const result = await tool
        .build({ file_path: imagePath })
        .execute(abortSignal);

      const parts = result.llmContent as Array<{
        inlineData?: { data: string; mimeType: string };
        text?: string;
      }>;
      expect(parts).toHaveLength(1);
      expect(parts[0].inlineData).toEqual({
        data: originalBase64,
        mimeType: 'image/png',
      });
      expect(result.newMessages).toBeUndefined();
    });

    it('should handle PDF file via page extraction', async () => {
      const pdfPath = path.join(tempRootDir, 'document.pdf');
      await fsp.writeFile(pdfPath, Buffer.from('%PDF-1.4'));

      // Create a temp output dir with fake extracted images
      // （ページから抽出された画像の代わりに、偽の画像を置いた一時出力ディレクトリを作る）
      // 【補足】PDF はページごとに画像（JPEG）へ変換してモデルに渡す。変換（poppler の pdftoppm）は
      // モックし、出力ディレクトリの画像を読み込んで inlineData にする部分を確認する。
      const outputDir = path.join(tempRootDir, 'pdf-extract-output');
      await fsp.mkdir(outputDir, { recursive: true });
      const imgData = await createJpegBuffer(1, 1);
      await fsp.writeFile(path.join(outputDir, 'page-01.jpg'), imgData);

      // Mock extractPDFPages to succeed
      // （extractPDFPages が成功したことにする）
      const mockedExtractPDFPages = vi.mocked(extractPDFPages);
      mockedExtractPDFPages.mockResolvedValueOnce({
        success: true,
        data: {
          type: 'parts',
          file: {
            filePath: pdfPath,
            originalSize: 8,
            count: 1,
            outputDir,
          },
        },
      });

      const params: ReadFileToolParams = { file_path: pdfPath };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      const toolResultContent = result.llmContent as Array<
        Record<string, unknown>
      >;
      expect(toolResultContent).toHaveLength(1);
      expect(toolResultContent[0]).toHaveProperty('inlineData');
      expect(result.newMessages).toBeUndefined();
      expect(result.returnDisplay).toContain('Read PDF as images');
    });

    // 【補足】.bin などのバイナリ拡張子は、ファイルを開く前の build 時点で拒否する。
    it('should reject binary file at build time', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'binary.bin'),
      };
      expect(() => tool.build(params)).toThrow(/binary/i);
    });

    it('should handle SVG file as text', async () => {
      const svgPath = path.join(tempRootDir, 'image.svg');
      const svgContent = '<svg><circle cx="50" cy="50" r="40"/></svg>';
      await fsp.writeFile(svgPath, svgContent, 'utf-8');
      const params: ReadFileToolParams = { file_path: svgPath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      // SVG is read as text with line numbers
      // （SVG は画像ではなく、行番号付きのテキスト（XML）として読む）
      expect(result.llmContent).toContain(
        '1\t<svg><circle cx="50" cy="50" r="40"/></svg>',
      );
      expect(result.returnDisplay).toBe('');
    });

    it('should handle large SVG file', async () => {
      const svgPath = path.join(tempRootDir, 'large.svg');
      // Create SVG content larger than MAX_OUTPUT_SIZE (256KB)
      // （MAX_OUTPUT_SIZE（256KB）より大きい SVG を作る。テキスト扱いなのでサイズ超過エラーになる）
      const largeContent = '<svg>' + 'x'.repeat(300 * 1024) + '</svg>';
      await fsp.writeFile(svgPath, largeContent, 'utf-8');
      const params: ReadFileToolParams = { file_path: svgPath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result).toHaveProperty('error');
      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
    });

    // 【補足】空ファイルは空文字列ではなく <system-reminder> で「存在するが空」と明示する。
    // 空の結果だとモデルが読み込み失敗と誤解して再試行することがあるため。
    it('should handle empty file', async () => {
      const emptyPath = path.join(tempRootDir, 'empty.txt');
      await fsp.writeFile(emptyPath, '', 'utf-8');
      const params: ReadFileToolParams = { file_path: emptyPath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toBe(
        '<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>',
      );
      expect(result.returnDisplay).toBe('');
    });

    it('should support offset and limit for text files', async () => {
      const filePath = path.join(tempRootDir, 'paginated.txt');
      const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`);
      const fileContent = lines.join('\n');
      await fsp.writeFile(filePath, fileContent, 'utf-8');

      const params: ReadFileToolParams = {
        file_path: filePath,
        offset: 6,
        limit: 3,
      };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      const content = result.llmContent as string;
      expect(content).toContain('6\tLine 6');
      expect(content).toContain('7\tLine 7');
      expect(content).toContain('8\tLine 8');
      expect(content).not.toContain('Line 5');
      expect(content).not.toContain('Line 9');
      expect(result.returnDisplay).toBe('Read lines 6-8 of 20');
    });

    // 【補足】プロジェクト用一時ディレクトリ（大きなツール出力の保存先など）はワークスペース外でも読める。
    // 長いシェル出力をファイルに退避した後、モデルがそれを Read で読み直せるようにするため。
    it('should successfully read files from project temp directory', async () => {
      const tempDir = path.join(tempRootDir, '.temp');
      await fsp.mkdir(tempDir, { recursive: true });
      const tempFilePath = path.join(tempDir, 'temp-output.txt');
      const tempFileContent = 'This is temporary output content';
      await fsp.writeFile(tempFilePath, tempFileContent, 'utf-8');

      const params: ReadFileToolParams = { file_path: tempFilePath };
      const invocation = tool.build(params);

      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain(
        '1\tThis is temporary output content',
      );
      expect(result.returnDisplay).toBe('');
    });
  });

  // 【補足】自動メモリ（auto-memory: エージェントが過去セッションの知見を保存するファイル群。
  // ここではプロジェクト一時ディレクトリ配下の memory/）の鮮度注記のテスト。
  // 1 日より古いメモリファイルを読んだときだけ「内容が古い可能性がある」という注意書きを先頭に付け、
  // モデルが古い情報を事実として扱わないようにする。
  // writeMemoryFile は utimes で更新時刻を ageDays 日前にずらしたメモリファイルを作るヘルパー。
  // withAutoMemoryEnabled はツール内部の config を書き換えて機能の有効 / 無効を切り替える。
  describe('auto-memory freshness note', () => {
    const ONE_DAY_MS = 86_400_000;
    async function writeMemoryFile(
      relPath: string,
      content: string,
      ageDays: number,
    ): Promise<string> {
      const memDir = path.join(tempRootDir, '.temp', 'memory');
      await fsp.mkdir(memDir, { recursive: true });
      const filePath = path.join(memDir, relPath);
      await fsp.writeFile(filePath, content, 'utf-8');
      if (ageDays > 0) {
        const past = (Date.now() - ageDays * ONE_DAY_MS) / 1000;
        await fsp.utimes(filePath, past, past);
      }
      return filePath;
    }

    function withAutoMemoryEnabled(enabled: boolean) {
      (
        tool as unknown as {
          config: { isAutoMemoryEnabled: () => boolean };
        }
      ).config.isAutoMemoryEnabled = () => enabled;
    }

    it('prepends a staleness reminder when reading an old memory file', async () => {
      withAutoMemoryEnabled(true);
      const filePath = await writeMemoryFile('user_profile.md', 'hello', 5);

      const result = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);
      const content = result.llmContent as string;

      expect(content).toMatch(/^<system-reminder>This memory is 5 days old\./);
      expect(content).toContain('1\thello');
    });

    it('does not prepend on fresh memory files (≤1 day old)', async () => {
      withAutoMemoryEnabled(true);
      const filePath = await writeMemoryFile('user_profile.md', 'hello', 0);

      const result = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);
      const content = result.llmContent as string;

      expect(content).not.toContain('<system-reminder>');
      expect(content).toBe('1\thello');
    });

    it('does not prepend when auto memory is disabled', async () => {
      withAutoMemoryEnabled(false);
      const filePath = await writeMemoryFile('user_profile.md', 'hello', 10);

      const result = await tool
        .build({ file_path: filePath })
        .execute(abortSignal);
      const content = result.llmContent as string;

      expect(content).not.toContain('<system-reminder>');
    });

    it('does not prepend for files outside the auto-memory directory', async () => {
      withAutoMemoryEnabled(true);
      const outside = path.join(tempRootDir, 'regular.md');
      await fsp.writeFile(outside, 'hello', 'utf-8');
      const past = (Date.now() - 10 * ONE_DAY_MS) / 1000;
      await fsp.utimes(outside, past, past);

      const result = await tool
        .build({ file_path: outside })
        .execute(abortSignal);
      const content = result.llmContent as string;

      expect(content).not.toContain('<system-reminder>');
    });
  });

  // 【補足】Jupyter ノートブック（.ipynb）の読み込みテスト。ノートブックはセルを <cell id="..."> 形式の
  // テキストに変換し、出力（実行結果・画像）も含めてモデルに渡す。
  describe('notebook (.ipynb) support', () => {
    // 【補足】Read と NotebookEditTool の連携を、3 種類のエンコーディング（BOM なし UTF-8 / BOM 付き
    // UTF-8 / BOM 付き UTF-16LE）と CRLF 改行・絵文字を含むノートブックで確認する。手順:
    //   1. 未読のまま編集しようとすると権限確認前に拒否される（キャッシュを事前登録しない）
    //   2. replace / insert / delete の各モードで「Read → 編集 → 再 Read」を繰り返す
    //   3. 毎回、文字化け（U+FFFD）が無いこと、BOM の有無と CRLF が保たれること、
    //      編集対象外のセルとノートブック全体の metadata が変わらないこと、
    //      再 Read で編集後の内容が返り、キャッシュにも反映されることを確認する
    it.each([
      ['UTF-8 without BOM', 'utf8', ''],
      ['UTF-8 with BOM', 'utf8', '\uFEFF'],
      ['UTF-16LE with BOM', 'utf16le', '\uFEFF'],
    ] as const)(
      'reads, edits and rereads %s notebooks without seeding read state',
      async (_name, encoding, bom) => {
        const nbPath = path.join(tempRootDir, 'encoded.ipynb');
        const notebook: NotebookContent = {
          cells: [
            {
              id: 'target',
              cell_type: 'code',
              source: ['print("原中文😀")'],
              outputs: [{ output_type: 'stream', text: ['原输出😀\n'] }],
              execution_count: 1,
              metadata: {},
            },
            {
              id: 'untouched',
              cell_type: 'markdown',
              source: ['# 保留中文😀'],
              metadata: { unchanged: true },
            },
          ],
          metadata: { language_info: { name: 'python' } },
          nbformat: 4,
          nbformat_minor: 5,
        };
        await fsp.writeFile(
          nbPath,
          Buffer.from(
            bom + JSON.stringify(notebook, null, 1).replaceAll('\n', '\r\n'),
            encoding,
          ),
        );
        mockConfigInstance.getHookSystem = () => undefined;
        const editTool = new NotebookEditTool(mockConfigInstance);
        expect(fileReadState.get(nbPath)).toBeUndefined();
        const unread = editTool.build({
          notebook_path: nbPath,
          cell_id: 'target',
          new_source: 'replacement',
        });
        const unreadResult = await unread.validateBeforePermission!({
          signal: abortSignal,
          fileReadState,
        });
        expect(unreadResult?.error?.message).toContain(
          'File has not been read yet',
        );

        for (const editMode of ['replace', 'insert', 'delete'] as const) {
          const before = await tool
            .build({ file_path: nbPath })
            .execute(abortSignal);
          expect(before.error).toBeUndefined();
          expect(partToString(before.llmContent)).toContain('保留中文😀');
          expect(partToString(before.llmContent)).not.toContain('\uFFFD');
          const baseline = fileReadState.get(nbPath);
          expect(baseline).toMatchObject({
            offset: undefined,
            limit: undefined,
          });
          expect(baseline?.content).toContain('保留中文😀');
          const edit = editTool.build({
            notebook_path: nbPath,
            cell_id: 'target',
            edit_mode: editMode,
            ...(editMode !== 'delete' && { new_source: 'print("修改中文😀")' }),
            ...(editMode === 'insert' && { cell_type: 'code' }),
          });
          expect(
            await edit.validateBeforePermission!({
              signal: abortSignal,
              fileReadState,
            }),
          ).toBeUndefined();
          const result = await edit.execute(abortSignal);
          expect(result.error).toBeUndefined();
          const bytes = await fsp.readFile(nbPath);
          const written = bytes.toString(encoding);
          expect(written.startsWith('\uFEFF')).toBe(bom !== '');
          expect(written.startsWith('\uFEFF\uFEFF')).toBe(false);
          expect(written).not.toContain('\uFFFD');
          expect(written).not.toMatch(/(?<!\r)\n/);
          const updated = JSON.parse(stripBOM(written)) as NotebookContent;
          expect(updated.cells).toHaveLength(editMode === 'insert' ? 3 : 2);
          expect(updated.cells.find((cell) => cell.id === 'untouched')).toEqual(
            notebook.cells[1],
          );
          expect(updated.metadata).toEqual(notebook.metadata);
          expect(result.fileWrite?.writtenContent).toBe(
            written.replaceAll('\r\n', '\n'),
          );

          const reread = await tool
            .build({ file_path: nbPath })
            .execute(abortSignal);
          expect(reread.error).toBeUndefined();
          expect(partToString(reread.llmContent)).toContain('修改中文😀');
          expect(partToString(reread.llmContent)).not.toContain('原输出😀');
          expect(partToString(reread.llmContent)).not.toContain('\uFFFD');
          expect(fileReadState.get(nbPath)?.content).toContain('修改中文😀');
          if (editMode === 'delete')
            expect(updated.cells.some((cell) => cell.id === 'target')).toBe(
              false,
            );
        }
      },
    );

    // 【補足】GBK などの旧エンコーディングのノートブックは、Read 自体は成功する（文字化けを含む表示）が、
    // その後の NotebookEditTool は build 時に拒否し、ファイルのバイト列を一切変えないことを確認する。
    it('refuses a legacy-encoded notebook after a real Read without changing its bytes', async () => {
      const nbPath = path.join(tempRootDir, 'legacy.ipynb');
      const bytes = Buffer.concat([
        Buffer.from('{"cells":[{"id":"target","cell_type":"code","source":"'),
        Buffer.from([0xcb, 0xa2, 0xd0, 0xc2]),
        Buffer.from(
          '","metadata":{},"outputs":[]}],"metadata":{},"nbformat":4,"nbformat_minor":5}',
        ),
      ]);
      await fsp.writeFile(nbPath, bytes);
      expect(fileReadState.get(nbPath)).toBeUndefined();
      const read = await tool.build({ file_path: nbPath }).execute(abortSignal);
      expect(read.error).toBeUndefined();
      expect(fileReadState.get(nbPath)).toBeDefined();
      expect(() =>
        new NotebookEditTool(mockConfigInstance).build({
          notebook_path: nbPath,
          cell_id: 'target',
          new_source: 'replacement',
        }),
      ).toThrow(/is not valid UTF-8.*so nothing was written/);
      expect(await fsp.readFile(nbPath)).toEqual(bytes);
    });

    it('should read a simple notebook and return cell content', async () => {
      const nbPath = path.join(tempRootDir, 'test.ipynb');
      const notebook = {
        metadata: { language_info: { name: 'python' } },
        cells: [
          {
            id: 'abc123',
            cell_type: 'code',
            source: ['print("hello")'],
            outputs: [
              {
                output_type: 'stream',
                text: ['hello\n'],
              },
            ],
            execution_count: 1,
          },
          {
            id: 'def456',
            cell_type: 'markdown',
            source: ['# Title'],
            outputs: [],
          },
        ],
      };
      await fsp.writeFile(nbPath, JSON.stringify(notebook), 'utf-8');

      const params: ReadFileToolParams = { file_path: nbPath };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.returnDisplay).toBe('Read notebook (2 cells)');
      // Content should contain cell markers
      // （内容にはセルの区切りマーカー <cell id="..."> が含まれるはず）
      // 【補足】llmContent は文字列・Part の配列・単一の Part のいずれかになり得るので、
      // 三項演算子の連鎖でどの形でもテキストを取り出している。
      const content =
        typeof result.llmContent === 'string'
          ? result.llmContent
          : Array.isArray(result.llmContent)
            ? result.llmContent
                .filter(
                  (p): p is { text: string } =>
                    typeof p === 'object' && p !== null && 'text' in p,
                )
                .map((p) => p.text)
                .join('\n')
            : typeof result.llmContent === 'object' &&
                result.llmContent !== null &&
                'text' in result.llmContent
              ? result.llmContent.text
              : '';
      expect(content).toContain('<cell id="abc123">');
      expect(content).toContain('print("hello")');
      expect(content).toContain('<cell id="def456">');
      expect(content).toContain('# Title');
    });

    it('should include cell outputs as text', async () => {
      const nbPath = path.join(tempRootDir, 'output.ipynb');
      const notebook = {
        metadata: { language_info: { name: 'python' } },
        cells: [
          {
            id: 'cell-0',
            cell_type: 'code',
            source: ['1+1'],
            outputs: [
              {
                output_type: 'execute_result',
                data: { 'text/plain': ['2'] },
              },
            ],
            execution_count: 1,
          },
        ],
      };
      await fsp.writeFile(nbPath, JSON.stringify(notebook), 'utf-8');

      const params: ReadFileToolParams = { file_path: nbPath };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      const content =
        typeof result.llmContent === 'object' &&
        result.llmContent !== null &&
        'text' in result.llmContent
          ? result.llmContent.text
          : '';
      expect(content).toContain('2');
    });

    it('should include notebook images as inline data', async () => {
      const nbPath = path.join(tempRootDir, 'images.ipynb');
      const notebook = {
        metadata: { language_info: { name: 'python' } },
        cells: [
          {
            id: 'cell-0',
            cell_type: 'code',
            source: ['import matplotlib'],
            outputs: [
              {
                output_type: 'display_data',
                data: {
                  'image/png': 'iVBORw0KGgoAAAANSUhEUg==',
                },
              },
            ],
            execution_count: 1,
          },
        ],
      };
      await fsp.writeFile(nbPath, JSON.stringify(notebook), 'utf-8');

      const params: ReadFileToolParams = { file_path: nbPath };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      // Should return multi-part content with text + image
      // （テキストと画像の複数 Part からなる内容を返すはず。matplotlib のグラフ等の出力画像も
      //  inlineData としてモデルに見せる）
      expect(Array.isArray(result.llmContent)).toBe(true);
      const parts = result.llmContent as Array<Record<string, unknown>>;
      const imagePart = parts.find((p) => 'inlineData' in p);
      expect(imagePart).toBeDefined();
    });

    // 【補足】同じ呼び出しを 2 回実行し、どちらでもセルのソースと出力を返すこと、キャッシュには
    // mtime と「セル配列の JSON」が記録されることを確認する。2 回目は ToolUseContext の無い
    // execute なので重複読み込み抑止は働かず、内容が返る（read-file-dedup.test.ts 参照）。
    it('returns notebook source and outputs on both initial read and unchanged reread', async () => {
      const nbPath = path.join(tempRootDir, 'cached.ipynb');
      const notebook = {
        metadata: { language_info: { name: 'python' } },
        cells: [
          {
            id: 'cell-0',
            cell_type: 'code',
            source: ['print("cached output")'],
            outputs: [{ output_type: 'stream', text: ['cached output\n'] }],
          },
        ],
      };
      await fsp.writeFile(nbPath, JSON.stringify(notebook), 'utf-8');

      const params: ReadFileToolParams = { file_path: nbPath };
      const invocation = tool.build(params);
      for (let read = 0; read < 2; read++) {
        const result = await invocation.execute(abortSignal);
        expect(result.error).toBeUndefined();
        const content = partToString(result.llmContent);
        expect(content).toContain('<cell id="cell-0">');
        expect(content).toContain('print("cached output")');
        expect(content).toContain('\ncached output\n');
        expect(result.toolUseResult).toMatchObject({
          type: 'notebook',
          file: {
            cells: [{ cellType: 'code', source: 'print("cached output")' }],
          },
        });
        expect(fileReadState.get(nbPath)).toMatchObject({
          timestamp: Math.floor((await fsp.stat(nbPath)).mtimeMs),
          offset: undefined,
          limit: undefined,
        });
        expect(JSON.parse(fileReadState.get(nbPath)!.content)).toMatchObject([
          { cellType: 'code', source: 'print("cached output")' },
        ]);
      }
    });
  });

  // 【補足】PDF の pages 引数（"5" や "1-10" のようなページ指定）のテスト。
  // - PDF 以外に pages を指定するとエラー（空文字・空白だけなら無視）
  // - 書式不正や、1 回で読める最大ページ数を超える範囲は build 時に拒否
  // - pages 未指定でページ数が多すぎる PDF は、pages を使うよう案内してエラーにする
  // - ページの画像化に必要な poppler（pdftoppm）が無い場合は、インストール方法を案内する
  describe('PDF pages parameter', () => {
    it('should reject pages param on non-PDF files at build time', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'test.txt'),
        pages: '1-5',
      };
      expect(() => tool.build(params)).toThrow(
        /pages parameter is only applicable to PDF files/,
      );
    });

    it('should ignore blank pages param on non-PDF files at build time', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'test.txt'),
        pages: '',
      };
      expect(() => tool.build(params)).not.toThrow();

      const blankParams: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'test.txt'),
        pages: '   ',
      };
      expect(() => tool.build(blankParams)).not.toThrow();
    });

    it('should reject invalid pages format at build time', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'doc.pdf'),
        pages: 'abc',
      };
      expect(() => tool.build(params)).toThrow(/Invalid pages parameter/);
    });

    it('should reject page range exceeding maximum at build time', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'doc.pdf'),
        pages: '1-50',
      };
      expect(() => tool.build(params)).toThrow(/Page range exceeds maximum/);
    });

    it('should accept valid single page', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'doc.pdf'),
        pages: '5',
      };
      const invocation = tool.build(params);
      expect(typeof invocation).not.toBe('string');
    });

    it('should accept valid page range', () => {
      const params: ReadFileToolParams = {
        file_path: path.join(tempRootDir, 'doc.pdf'),
        pages: '1-10',
      };
      const invocation = tool.build(params);
      expect(typeof invocation).not.toBe('string');
    });

    it('should return error for PDF with too many pages (no pages param)', async () => {
      const pdfPath = path.join(tempRootDir, 'big.pdf');
      await fsp.writeFile(pdfPath, Buffer.from('%PDF-1.4'));

      // Mock getPDFPageCount to return a large number
      // （getPDFPageCount が大きなページ数を返すようにする）
      const mockedGetPDFPageCount = vi.mocked(getPDFPageCount);
      mockedGetPDFPageCount.mockResolvedValueOnce(50);

      const params: ReadFileToolParams = { file_path: pdfPath };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).toContain('too many to read at once');
      expect(result.llmContent).toContain('pages parameter');
    });

    it('should return poppler install guidance when extraction fails', async () => {
      const pdfPath = path.join(tempRootDir, 'small.pdf');
      const pdfContent = Buffer.from('%PDF-1.4 small content');
      await fsp.writeFile(pdfPath, pdfContent);

      // Mock getPDFPageCount to return small number (within threshold)
      // （getPDFPageCount が小さいページ数（しきい値以内）を返すようにする）
      const mockedGetPDFPageCount = vi.mocked(getPDFPageCount);
      mockedGetPDFPageCount.mockResolvedValueOnce(5);

      // Mock extractPDFPages to fail (poppler not installed)
      // （extractPDFPages が失敗するようにする。poppler 未インストールの想定）
      const mockedExtractPDFPages = vi.mocked(extractPDFPages);
      mockedExtractPDFPages.mockResolvedValueOnce({
        success: false,
        error: {
          reason: 'unavailable',
          message:
            'pdftoppm is not installed. Install poppler-utils (e.g. `brew install poppler` or `apt-get install poppler-utils`) to enable PDF page rendering.',
        },
      });

      const params: ReadFileToolParams = { file_path: pdfPath };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeDefined();
      expect(result.llmContent).toContain('poppler-utils');
      expect(result.llmContent).toContain('brew install poppler');
    });

    it('should extract specific pages when pages param is provided', async () => {
      const pdfPath = path.join(tempRootDir, 'extract.pdf');
      await fsp.writeFile(pdfPath, Buffer.from('%PDF-1.4'));

      // Create a temp output dir with fake extracted images
      // （抽出済みページ画像の代わりに、偽の画像 2 枚を置いた一時出力ディレクトリを作る）
      const outputDir = path.join(tempRootDir, 'pdf-output');
      await fsp.mkdir(outputDir, { recursive: true });
      const imgData = await createJpegBuffer(1, 1);
      await fsp.writeFile(path.join(outputDir, 'page-01.jpg'), imgData);
      await fsp.writeFile(path.join(outputDir, 'page-02.jpg'), imgData);

      // Mock extractPDFPages
      // （extractPDFPages をモックし、2 ページ分の抽出に成功したことにする）
      const mockedExtractPDFPages = vi.mocked(extractPDFPages);
      mockedExtractPDFPages.mockResolvedValueOnce({
        success: true,
        data: {
          type: 'parts',
          file: {
            filePath: pdfPath,
            originalSize: 1000,
            count: 2,
            outputDir,
          },
        },
      });

      const params: ReadFileToolParams = {
        file_path: pdfPath,
        pages: '1-2',
      };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.returnDisplay).toBe('Read PDF pages 1-2 (2 pages)');
      const toolResultContent = result.llmContent as Array<
        Record<string, unknown>
      >;
      expect(toolResultContent).toHaveLength(2);
      for (const part of toolResultContent) {
        expect(part).toHaveProperty('inlineData');
      }
      expect(result.newMessages).toBeUndefined();
    });

    it('should return error when extractPDFPages fails', async () => {
      const pdfPath = path.join(tempRootDir, 'fail.pdf');
      await fsp.writeFile(pdfPath, Buffer.from('%PDF-1.4'));

      const mockedExtractPDFPages = vi.mocked(extractPDFPages);
      mockedExtractPDFPages.mockResolvedValueOnce({
        success: false,
        error: {
          reason: 'unavailable',
          message: 'pdftoppm is not installed.',
        },
      });

      const params: ReadFileToolParams = {
        file_path: pdfPath,
        pages: '1-5',
      };
      const invocation = tool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeDefined();
      expect(result.llmContent).toContain('pdftoppm is not installed');
    });
  });

  // 【補足】LLM に渡すツール定義（スキーマ）のテスト。説明文はスナップショット（toMatchSnapshot。
  // __snapshots__ に保存された前回の出力と比較する）で固定し、意図しない変更を検出する。
  // SIMPLE_SYSTEM_PROMPT_ENV を有効にすると、軽量モデル向けの簡潔な説明（Lean Read description）に切り替わる。
  describe('getSchema', () => {
    it('should return the base schema when no modelId is provided', () => {
      const schema = tool.getSchema();
      expect(schema.name).toBe(ReadFileTool.Name);
      expect(schema.description).toMatchSnapshot();
      expect(
        (schema.parametersJsonSchema as { properties: Record<string, unknown> })
          .properties,
      ).toHaveProperty('offset');
    });

    it('should return the schema when modelId is provided', () => {
      const modelId = 'gemini-2.0-flash';
      const schema = tool.getSchema(modelId);
      expect(schema.name).toBe(ReadFileTool.Name);
      expect(schema.description).toMatchSnapshot();
    });

    it('returns the Lean Read description through the model-aware schema', () => {
      vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, '1');

      const description = tool.getSchema('lean-model').description ?? '';

      expect(description).toContain('`file_path` must be an absolute path');
      expect(description).not.toContain('You can access any file directly');
      expect(description).toContain('Reads up to 2000 lines by default.');
    });
  });

  // 【補足】現在のモデルが画像入力（vision）に対応していない場合、画像を送らずに「このモデルは画像を
  // 読めない」という情報メッセージを返す（エラーではない）ことを確認する。非対応モデルに画像を送ると
  // API エラーになり会話が続けられなくなるため。makeToolWithModel は getModel だけを変えた Config で
  // ツールを作るヘルパー。モデル一覧（getModelProviderManager）は空のものを使う。
  describe('vision-capability gate', () => {
    function makeToolWithModel(model: string | undefined): ReadFileTool {
      const cfg = {
        fileReadState,
        getTargetDir: () => tempRootDir,
        getActiveModel: () => 'gemini-2.5-pro',
        getModel: model === undefined ? undefined : () => model,
        getWorkspaceContext: () => createMockWorkspaceContext(tempRootDir),
        storage: {
          getProjectTempDir: () => path.join(tempRootDir, '.temp'),
          getProjectMemoryTempDir: () =>
            path.join(tempRootDir, '.temp', 'memory'),
        },
        isInteractive: () => false,
        isAutoMemoryEnabled: () => false,
        isAutoMemoryUserScopeEnabled: () => false,
        getModelProviderManager: emptySnapshotSource.getModelProviderManager,
        isPathAllowed(this: Config, absolutePath: string): boolean {
          const workspaceContext = this.getWorkspaceContext();
          if (workspaceContext.isPathWithinWorkspace(absolutePath)) {
            return true;
          }
          const projectTempDir = this.storage.getProjectTempDir();
          return isSubpath(path.resolve(projectTempDir), absolutePath);
        },
        validatePathAccess(this: Config, absolutePath: string): string | null {
          if (this.isPathAllowed(absolutePath)) {
            return null;
          }
          const workspaceDirs = this.getWorkspaceContext().getDirectories();
          const projectTempDir = this.storage.getProjectTempDir();
          return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
        },
      } as unknown as Config;
      return new ReadFileTool(cfg);
    }

    it('returns informational message (not an error) when current model lacks vision capability', async () => {
      const imagePath = path.join(tempRootDir, 'gated.png');
      await fsp.writeFile(
        imagePath,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      // Unknown model key → catalog returns undefined → is_vl defaults to
      // false → gate fires.
      //
      // 日本語
      // 未知のモデルキー → カタログは undefined を返す → is_vl（vision 対応フラグ）は既定の false →
      // ゲートが働く（画像は送らない）。
      const gatedTool = makeToolWithModel('lite-no-vision-test');
      const invocation = gatedTool.build({ file_path: imagePath });
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/does not support reading image/);
      expect(result.llmContent).toMatch(/\(png\)/);
      expect(result.newMessages).toBeUndefined();
    });

    it('allows image read when getModel is undefined (legacy / no-config path)', async () => {
      const imagePath = path.join(tempRootDir, 'allowed.png');
      const imageBuffer = await createPngBuffer(16, 16);
      await fsp.writeFile(imagePath, imageBuffer);
      // tool from outer beforeEach has no getModel → gate is skipped.
      // （外側の beforeEach で作ったツールの Config には getModel が無い → ゲートは判定されず画像を返す。
      //  従来の設定なしの経路との互換性のため）
      const invocation = tool.build({ file_path: imagePath });
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toEqual([
        {
          inlineData: {
            data: imageBuffer.toString('base64'),
            mimeType: 'image/png',
          },
        },
      ]);
    });
  });
});

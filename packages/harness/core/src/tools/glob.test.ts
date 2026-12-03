/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GlobTool, globGetPath, type GlobToolParams } from './glob.js';
import type { GlobResult } from './tools.js';
import { partListUnionToString } from '../core/llmRequest.js';
import path from 'node:path';
import { isSubpath } from '../utils/paths.js';
import fs from 'node:fs/promises';
import * as syncFs from 'node:fs';
import * as asyncFs from 'node:fs/promises';
import os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { ToolErrorType } from './tool-error.js';
import { projectProgrammaticResult } from '../codemode/contracts.js';
import * as globUtils from '../utils/glob.js';
import { DEFAULT_FILE_FILTERING_OPTIONS } from '../config/constants.js';
import {
  runWithCwdOverride,
  resetForTest as resetShellCwd,
} from '../utils/Shell.js';

// 【補足】このファイルの役割: glob.ts の GlobTool（LLM が `**/*.ts` のような glob パターンで
// ファイルを探すためのツール）の単体テスト。実際の一時ディレクトリにファイルを作り、
// 内部で ripgrep（rg --files）を使った検索結果を検証する。主な観点:
//   - パターン一致・大文字小文字の区別・更新日時順（古い順）の並び
//   - パラメータ検証（validateToolParams）では FS に触れず、存在確認は実行時に行うこと
//   - 作業ディレクトリ外かどうかの判定は権限レイヤー（filesystem-permissions）に任せること
//   - Read の deny ルールに当たるファイルを結果から隠すこと
// GlobTool はツールレジストリに登録され、エージェントのツール呼び出し（Tool Calling）から実行される。

// 【補足】{ spy: true } は「モジュールの本物の実装を保ったまま、全エクスポートを spy（呼び出し記録付き）にする」指定。
// 普段は本物どおり動き、必要なテストだけ mockResolvedValueOnce 等で振る舞いを差し替えたり、
// 呼ばれたかどうか（toHaveBeenCalled）を検査したりできる。
vi.mock('../utils/glob.js', { spy: true });
vi.mock('node:fs', { spy: true });
vi.mock('node:fs/promises', { spy: true });

describe('GlobTool', () => {
  let tempRootDir: string; // This will be the rootDirectory for the GlobTool instance （GlobTool インスタンスのルートディレクトリになる）
  let globTool: InstanceType<typeof GlobTool>;
  const abortSignal = new AbortController().signal;
  let mockConfig: Config;

  // 【補足】returnDisplay（UI 表示用の構造化結果 GlobResult）が、指定のファイル名一覧・件数・
  // 打ち切り（truncated）フラグと一致するか検証するヘルパー。所要時間 durationMs は値が毎回違うので型だけ見る。
  const expectGlobResult = (
    display: unknown,
    filenames: string[],
    truncated = false,
  ) => {
    const globResult = display as GlobResult;
    expect(globResult).toMatchObject({
      numFiles: filenames.length,
      filenames,
      truncated,
    });
    expect(typeof globResult.durationMs).toBe('number');
  };

  beforeEach(async () => {
    // Create a unique root directory for each test run
    // テストごとに一意なルートディレクトリを作る
    tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glob-tool-root-'));
    // 【補足】セッションのカレントディレクトリ（Shell.ts が管理）を一時ディレクトリに合わせる。
    // path 省略時や相対 path はこのディレクトリ基準で解決される。
    resetShellCwd(tempRootDir);
    await fs.writeFile(path.join(tempRootDir, '.git'), ''); // Fake git repo （偽の git リポジトリ。.gitignore 処理などが git ルートとして扱うため）

    const rootDir = tempRootDir;
    const workspaceContext = createMockWorkspaceContext(rootDir);
    const fileDiscovery = new FileDiscoveryService(rootDir);

    const mockStorage = {
      getProjectTempDir: vi.fn().mockReturnValue('/tmp/project'),
    };

    // 【補足】Config（アプリ全体の設定オブジェクト）の代わりに、GlobTool が使うメソッドだけを持つ
    // 簡易オブジェクトを用意する。isPathAllowed / validatePathAccess は本物に近い実装で、
    // 「ワークスペース内またはプロジェクト temp 内なら許可」という判定を再現している。
    // `as unknown as Config` は「型が合わないことを承知で Config として扱う」二段キャスト（テストでよく使う）。
    mockConfig = {
      getTargetDir: () => rootDir,
      getWorkspaceContext: () => workspaceContext,
      getFileService: () => fileDiscovery,
      getFileFilteringOptions: () => DEFAULT_FILE_FILTERING_OPTIONS,
      getFileExclusions: () => ({ getGlobExcludes: () => [] }),
      getPermissionMode: () => 'default' as const,
      storage: mockStorage,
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

    globTool = new GlobTool(mockConfig);

    // Create some test files and directories within this root
    // Top-level files
    // ルート内にテスト用のファイルとディレクトリを作る
    // 【補足】作成されるツリー:
    //   fileA.txt, FileB.TXT, older.sortme, newer.sortme, .git
    //   sub/fileC.md, sub/FileD.MD
    //   sub/deep/fileE.log
    // まずはトップレベルのファイル
    await fs.writeFile(path.join(tempRootDir, 'fileA.txt'), 'contentA');
    await fs.writeFile(path.join(tempRootDir, 'FileB.TXT'), 'contentB'); // Different case for testing （大文字小文字の違いを試すため）

    // Subdirectory and files within it
    // サブディレクトリとその中のファイル
    await fs.mkdir(path.join(tempRootDir, 'sub'));
    await fs.writeFile(path.join(tempRootDir, 'sub', 'fileC.md'), 'contentC');
    await fs.writeFile(path.join(tempRootDir, 'sub', 'FileD.MD'), 'contentD'); // Different case （大文字小文字違い）

    // Deeper subdirectory
    // さらに深いサブディレクトリ
    await fs.mkdir(path.join(tempRootDir, 'sub', 'deep'));
    await fs.writeFile(
      path.join(tempRootDir, 'sub', 'deep', 'fileE.log'),
      'contentE',
    );

    // Files for mtime sorting test
    // 更新日時（mtime）順ソートのテスト用ファイル
    await fs.writeFile(path.join(tempRootDir, 'older.sortme'), 'older_content');
    // Ensure a noticeable difference in modification time
    // 更新日時にはっきり差が出るよう 50ms 待つ（setTimeout を Promise で包んで await する定番の書き方）
    await new Promise((resolve) => setTimeout(resolve, 50));
    await fs.writeFile(path.join(tempRootDir, 'newer.sortme'), 'newer_content');
  });

  afterEach(async () => {
    resetShellCwd();
    // Clean up the temporary root directory
    // 一時ルートディレクトリを後片付けする（あわせて全モックの記録と差し替えをリセット）
    await fs.rm(tempRootDir, { recursive: true, force: true });
    vi.resetAllMocks();
  });

  describe('execute', () => {
    it('should search only the target directory when no path is given', async () => {
      // The default root must be a single directory: it is the one directory
      // the permission layer checks for a no-path call, so fanning out over
      // extra workspace roots would search unchecked directories.
      // Asserted on the search target rather than on results, so the test does
      // not depend on a working ripgrep binary.
      //
      // 日本語
      // path 省略時の既定の検索ルートは 1 つのディレクトリでなければならない。権限レイヤーが
      // path なし呼び出しでチェックするのはその 1 ディレクトリだけなので、追加のワークスペースルートにまで
      // 広げて検索すると、権限チェックを受けていないディレクトリを検索してしまう。
      // 検索結果ではなく検索対象（glob の第 2 引数）を検証するので、ripgrep バイナリが
      // 動かない環境でもこのテストは成立する。
      // 【補足】mock.calls は spy に記録された全呼び出しの引数配列。call[1] が検索ディレクトリ。
      vi.mocked(
        mockConfig.getWorkspaceContext().getDirectories,
      ).mockReturnValue([tempRootDir, path.join(os.tmpdir(), 'second-root')]);

      const invocation = globTool.build({ pattern: '*.txt' });
      await invocation.execute(abortSignal);

      const searchedDirs = vi
        .mocked(globUtils.glob)
        .mock.calls.map((call) => call[1]);
      expect(searchedDirs).toEqual([tempRootDir]);
    });

    it('should find files matching a simple pattern in the root', async () => {
      const params: GlobToolParams = { pattern: '*.txt' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      // Ripgrep is case-sensitive by default, so *.txt only matches fileA.txt
      // ripgrep は既定で大文字小文字を区別するため、*.txt は fileA.txt にだけ一致する
      // 【補足】llmContent は LLM に返すテキスト、returnDisplay は UI 表示用の構造化データ。
      // 末尾の 30000 はこのテストのタイムアウト（ms）。実プロセスの ripgrep を起動するため長めにしている。
      expect(result.llmContent).toContain('fileA.txt');
      expectGlobResult(result.returnDisplay, ['fileA.txt']);
    }, 30000);

    it('should find files case-sensitively by default (pattern: *.txt)', async () => {
      const params: GlobToolParams = { pattern: '*.txt' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain('fileA.txt');
      expect(result.llmContent).not.toContain('FileB.TXT');
    }, 30000);

    it('should find files case-sensitively by default (pattern: *.TXT)', async () => {
      const params: GlobToolParams = { pattern: '*.TXT' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      // Ripgrep is case-sensitive by default, so *.TXT only matches FileB.TXT
      // ripgrep は既定で大文字小文字を区別するため、*.TXT は FileB.TXT にだけ一致する
      expect(result.llmContent).toContain('FileB.TXT');
      expect(result.llmContent).not.toContain('fileA.txt');
    }, 30000);

    it('should find only matching case (pattern: *.TXT)', async () => {
      const params: GlobToolParams = {
        pattern: '*.TXT',
      };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      // Ripgrep is case-sensitive, so *.TXT only matches FileB.TXT
      // ripgrep は大文字小文字を区別するため、*.TXT は FileB.TXT にだけ一致する
      expect(result.llmContent).toContain('FileB.TXT');
    }, 30000);

    it('should find files using a pattern that includes a subdirectory', async () => {
      const params: GlobToolParams = { pattern: '**/sub/*.md' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      // Ripgrep is case-sensitive by default, so only fileC.md matches
      // ripgrep は既定で大文字小文字を区別するため、fileC.md だけが一致する（FileD.MD は不一致）
      expect(result.llmContent).toContain('sub/fileC.md');
      expectGlobResult(result.returnDisplay, ['sub/fileC.md']);
    }, 30000);

    it('should find files in a specified relative path (relative to rootDir)', async () => {
      const params: GlobToolParams = { pattern: '*.md', path: 'sub' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      // Ripgrep is case-sensitive by default, so only fileC.md matches
      // ripgrep は既定で大文字小文字を区別するため、fileC.md だけが一致する
      // 【補足】結果のパスは検索ディレクトリ（sub）ではなく作業ルート基準の相対パス（sub/fileC.md）で返る。
      expect(result.llmContent).toContain('sub/fileC.md');
      expectGlobResult(result.returnDisplay, ['sub/fileC.md']);
    }, 30000);

    it('should find files using a deep globstar pattern (e.g., **/*.log)', async () => {
      const params: GlobToolParams = { pattern: '**/*.log' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain('sub/deep/fileE.log');
      expectGlobResult(result.returnDisplay, ['sub/deep/fileE.log']);
    }, 30000);

    it('should return "No files found" message when pattern matches nothing', async () => {
      const params: GlobToolParams = { pattern: '*.nonexistent' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain('No files found');
      expectGlobResult(result.returnDisplay, []);
      // 【補足】projectProgrammaticResult はツール結果を「コードから使う形式」（codemode 用の構造化結果）に
      // 射影する関数。0 件でも totalMatches / countIsComplete などのメタデータが揃っていることを確認する。
      expect(
        projectProgrammaticResult(globTool.programmatic, result),
      ).toEqual({
        filenames: [],
        numFiles: 0,
        truncated: false,
        totalMatches: 0,
        countIsComplete: true,
      });
    }, 30000);

    // 【補足】検索が途中で打ち切られた（truncated=true, 件数が不完全）場合、見える結果が空でも
    // その事実を失わずに返すこと。これが無いと LLM は「ファイルは存在しない」と誤解してしまう。
    it('preserves incomplete search metadata even when the visible result is empty', async () => {
      vi.mocked(globUtils.glob).mockResolvedValueOnce({
        files: [],
        truncated: true,
        totalMatches: 0,
        countIsComplete: false,
      });
      const result = await globTool
        .build({ pattern: '*.txt' })
        .execute(abortSignal);
      expect(
        projectProgrammaticResult(globTool.programmatic, result),
      ).toMatchObject({
        filenames: [],
        truncated: true,
        totalMatches: 0,
        countIsComplete: false,
      });
    });

    it('should find files with special characters in the name', async () => {
      await fs.writeFile(path.join(tempRootDir, 'file[1].txt'), 'content');
      // 【補足】glob では `[...]` が文字クラスなので、リテラルの `[` `]` は `[[]` `[]]` とエスケープする。
      const params: GlobToolParams = { pattern: 'file[[]1[]].txt' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain('file[1].txt');
      expectGlobResult(result.returnDisplay, ['file[1].txt']);
    }, 30000);

    it('should find files with special characters like [] and () in the path', async () => {
      const filePath = path.join(
        tempRootDir,
        'src/app/[test]/(dashboard)/testing/components/code.tsx',
      );
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, 'content');

      // Use globstar to match files with special characters in path
      // パスに特殊文字を含むファイルに globstar（`**`）で一致させる
      // 【補足】Next.js のルーティング（[test] や (dashboard)）のようなディレクトリ名でも結果が壊れないことを確認。
      const params: GlobToolParams = {
        pattern: '**/code.tsx',
      };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      expect(result.llmContent).toContain('code.tsx');
      expectGlobResult(result.returnDisplay, [
        'src/app/[test]/(dashboard)/testing/components/code.tsx',
      ]);
    }, 30000);

    it('should sort files by modification time (oldest first)', async () => {
      const params: GlobToolParams = { pattern: '*.sortme' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      const llmContent = partListUnionToString(result.llmContent);
      const newerIndex = llmContent.indexOf('newer.sortme');
      const olderIndex = llmContent.indexOf('older.sortme');
      // ripgrep sorts by modification time oldest first with --sort=modified
      // ripgrep は --sort=modified で更新日時の古い順に並べる
      expect(olderIndex).toBeLessThan(newerIndex);
    }, 30000);

    // 【補足】検索処理が例外を投げても execute は例外を外に投げず、error フィールドに種別を入れて返す。
    // エージェントはこのエラー結果を LLM に返し、LLM が別の方法を試せるようにする。
    it('should return a GLOB_EXECUTION_ERROR on glob failure', async () => {
      vi.mocked(globUtils.glob).mockRejectedValue(new Error('Glob failed'));
      const params: GlobToolParams = { pattern: '*' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);
      expect(result.error?.type).toBe(ToolErrorType.GLOB_EXECUTION_ERROR);
    }, 30000);
  });

  // 【補足】validateToolParams は LLM が渡した引数の形式チェック。null = 問題なし、文字列 = エラーメッセージ。
  // ここでは JSON スキーマ違反（pattern 欠落）と空パターンだけを弾き、パスの存在確認や
  // ワークスペース外判定はしない（存在確認は実行時、範囲判定は権限レイヤー）という役割分担を検証する。
  describe('validateToolParams', () => {
    it('should return null for valid parameters', () => {
      const params: GlobToolParams = { pattern: '*.txt' };
      expect(globTool.validateToolParams(params)).toBeNull();
    });

    it('should return null for valid parameters with path', () => {
      const params: GlobToolParams = { pattern: '*.txt', path: 'sub' };
      expect(globTool.validateToolParams(params)).toBeNull();
    });

    it('should return null for valid parameters with absolute path within workspace', async () => {
      const params: GlobToolParams = {
        pattern: '*.txt',
        path: tempRootDir,
      };
      expect(globTool.validateToolParams(params)).toBeNull();
    });

    it('should return error if pattern is missing', () => {
      const params = {} as unknown as GlobToolParams;
      expect(globTool.validateToolParams(params)).toContain(
        "params must have required property 'pattern'",
      );
    });

    it('should return error if pattern is an empty string', () => {
      const params: GlobToolParams = { pattern: '' };
      expect(globTool.validateToolParams(params)).toContain(
        "The 'pattern' parameter cannot be empty",
      );
    });

    it('should return error if pattern is only whitespace', () => {
      const params: GlobToolParams = { pattern: '   ' };
      expect(globTool.validateToolParams(params)).toContain(
        "The 'pattern' parameter cannot be empty",
      );
    });

    // 【補足】path に数値 123 のような型違いが来ても、スキーマ側で文字列に変換（coerce）される想定。
    // 検証段階ではそのパスを調べず、実行時まで先送りする。
    it('should defer probing a schema-coerced path until execution', () => {
      const params = {
        pattern: '*',
        path: 123,
      } as unknown as GlobToolParams;
      expect(globTool.validateToolParams(params)).toBeNull();
    });

    it('should leave workspace boundary checks to the permission layer', () => {
      const params: GlobToolParams = { pattern: '*', path: '../' };
      expect(globTool.validateToolParams(params)).toBeNull();
    });

    it('should report a missing directory during execution, not validation', async () => {
      const params: GlobToolParams = {
        pattern: '*',
        path: 'non-existent',
      };
      expect(globTool.validateToolParams(params)).toBeNull();
      const result = await globTool.build(params).execute(abortSignal);
      expect(result.error?.message).toContain('Search path does not exist');
      expect(globUtils.glob).not.toHaveBeenCalled();
    });

    it('should reject a file as a search directory during execution', async () => {
      await fs.writeFile(path.join(tempRootDir, 'not-a-dir'), 'content');
      const params: GlobToolParams = { pattern: '*', path: 'not-a-dir' };
      expect(globTool.validateToolParams(params)).toBeNull();
      const result = await globTool.build(params).execute(abortSignal);
      expect(result.error?.message).toContain('Search path is not a directory');
      expect(globUtils.glob).not.toHaveBeenCalled();
    });
  });

  // 【補足】ワークスペース境界（作業ディレクトリ外か）はツール自身では判定しない。
  // `..` や `/` でも検証は通り、外側へのアクセスは権限レイヤーが ask（ユーザー確認）にする。
  // ツール側で拒否してしまうと、ユーザーが許可したい場合でも使えなくなるため。
  describe('workspace boundary validation', () => {
    it('should leave workspace boundary validation to the permission layer', () => {
      expect(globTool.validateToolParams({ pattern: '*' })).toBeNull();
      expect(
        globTool.validateToolParams({ pattern: '*', path: '.' }),
      ).toBeNull();
      expect(
        globTool.validateToolParams({ pattern: '*', path: tempRootDir }),
      ).toBeNull();

      for (const searchPath of ['..', '/']) {
        expect(
          globTool.validateToolParams({ pattern: '*', path: searchPath }),
        ).toBeNull();
      }
    });

    // 【補足】build（ツール呼び出しオブジェクトの生成）の段階では、ファイルシステムを一切調べないこと。
    // build は権限確認より前に走るため、ここで `//server/share`（UNC パス）に stat などを行うと、
    // ユーザーの許可前に Windows が SMB 接続して認証情報を送ってしまう恐れがある。
    // existsSync/statSync/realpathSync/stat を「呼ばれたら例外」に差し替え、さらに呼び出し記録も無いことを確認する。
    // 最後に mockRestore で本物の実装に戻す。
    it('should never probe paths during build, including network patterns and CWD', () => {
      const probes = [
        syncFs.existsSync,
        syncFs.statSync,
        syncFs.realpathSync,
        asyncFs.stat,
      ];
      for (const probe of probes) {
        vi.mocked(probe).mockClear();
        vi.mocked(probe).mockImplementation(() => {
          throw new Error('Unexpected filesystem probe');
        });
      }
      runWithCwdOverride('//server/share', () => {
        for (const params of [
          { pattern: '*' },
          { pattern: '*', path: 'child' },
          { pattern: '*', path: '//server/share' },
          { pattern: '*', path: ' //server/share ' },
          { pattern: '//server/share/**/*.ts', path: tempRootDir },
          { pattern: '*', path: tempRootDir },
        ]) {
          expect(() => globTool.build(params)).not.toThrow();
        }
      });
      for (const probe of probes) {
        expect(probe).not.toHaveBeenCalled();
        vi.mocked(probe).mockRestore();
      }
    });

    it('should accept a missing absolute path until execution', () => {
      const result = globTool.validateToolParams({
        pattern: '*',
        path: '/tmp/outside',
      });
      expect(result).toBeNull();
    });

    it('should work with paths in workspace subdirectories', async () => {
      const subDir = path.join(tempRootDir, 'allowed-sub');
      await fs.mkdir(subDir);
      expect(
        globTool.validateToolParams({ pattern: '*', path: 'allowed-sub' }),
      ).toBeNull();
    });
  });

  // 【補足】getDescription() は確認ダイアログなどに表示する「何を検索するか」の説明文。
  // runWithCwdOverride で一時的にカレントディレクトリを sub に変え、その時点の検索ルートが反映されることを確認する。
  // pattern が絶対パスの場合は path 指定より優先されるため、範囲表示は './' になる。
  describe('search scope description', () => {
    it('describes the live search root, including absolute pattern overrides', () => {
      runWithCwdOverride(path.join(tempRootDir, 'sub'), () => {
        for (const [params, expectedScope] of [
          [{ pattern: '*.md' }, 'sub'],
          [{ pattern: '*.log', path: 'deep' }, path.join('sub', 'deep')],
          [{ pattern: path.join(tempRootDir, '*.txt'), path: 'deep' }, './'],
        ] as const) {
          expect(globTool.build(params).getDescription()).toBe(
            `'${params.pattern}' within ${expectedScope}`,
          );
        }
      });
    });
  });

  describe('ignore file handling', () => {
    it('should use ignore patterns from config', async () => {
      await fs.writeFile(path.join(tempRootDir, 'ignored_test.txt'), 'content');
      await fs.writeFile(path.join(tempRootDir, 'visible_test.txt'), 'content');

      // Update mockConfig to return ignore patterns
      // mockConfig を、除外パターンを返すように差し替える
      // 【補足】Object.create(元のプロトタイプ) に既存プロパティと getCustomExcludes を合成し、
      // 「一部のメソッドだけ追加した複製」を作っている。元の mockConfig 自体は変更しない。
      mockConfig = Object.assign(
        Object.create(Object.getPrototypeOf(mockConfig)),
        mockConfig,
        {
          getCustomExcludes: () => ['ignored_test.txt'],
        },
      ) as Config;
      globTool = new GlobTool(mockConfig);

      const params: GlobToolParams = { pattern: '*_test.txt' };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.llmContent).toContain('visible_test.txt');
      expect(result.llmContent).not.toContain('ignored_test.txt');
      expectGlobResult(result.returnDisplay, ['visible_test.txt']);
    }, 30000);
  });

  describe('Read deny result filtering', () => {
    // The deny rule must use the double-slash absolute form; a single leading
    // slash is project-relative semantics. cwd for rule matching is the
    // config's target directory ('/opt/workspace' here).
    //
    // 日本語
    // deny ルールはスラッシュ 2 つの絶対パス形式で書く必要がある。先頭スラッシュ 1 つだと
    // プロジェクト相対の意味になる。ルール照合時の cwd は config のターゲットディレクトリ
    // （ここでは '/opt/workspace'）。
    // 【補足】setupDenyScenario は Config に permission（権限ルールの取得口）を付けた複製を作る。
    // undefined を渡すと permission 自体が無い状態（権限コンテキスト未設定）を再現する。
    const setupDenyScenario = (denyRules: string[] | undefined) => {
      mockConfig = Object.assign(
        Object.create(Object.getPrototypeOf(mockConfig)),
        mockConfig,
        {
          getTargetDir: () => '/opt/workspace',
          permission:
            denyRules === undefined
              ? undefined
              : {
                  getRules: () => ({
                    allow: {},
                    deny: { projectSettings: denyRules },
                    ask: {},
                  }),
                  getAdditionalDirectories: () => [],
                  getManagedRules: () => undefined,
                },
        },
      ) as Config;
      globTool = new GlobTool(mockConfig);
    };

    const mockSearchResults = () => {
      // Mimic the collector contract (utils/glob.ts): the deny filter is
      // applied before slicing. The predicate itself is the real one
      // executeGlob builds from the permission context — this is what the
      // test exercises.
      //
      // 日本語
      // 収集側（utils/glob.ts）の約束事を模倣する: deny フィルタはページ分割（slice）の前に適用される。
      // フィルタ関数（denyFilter）自体は executeGlob が権限コンテキストから組み立てる本物であり、
      // それこそがこのテストで検証している対象。
      // 【補足】glob の実検索は行わず、2 つの固定パスを候補として返す。mockImplementationOnce なので
      // この 1 回の呼び出しだけ差し替わる。
      vi.mocked(globUtils.glob).mockImplementationOnce(
        async (
          _pattern: string,
          _dir: string,
          { limit, offset }: { limit: number; offset: number },
          _signal: AbortSignal,
          _ignorePatterns?: string[],
          denyFilter?: (absolutePath: string) => boolean,
        ) => {
          const files = [
            '/opt/workspace/config/db.env',
            '/opt/workspace/config/app.conf',
          ].filter((f) => !denyFilter || !denyFilter(f));
          return {
            files: files.slice(offset, offset + limit),
            truncated: false,
            totalMatches: files.length,
            countIsComplete: true,
          };
        },
      );
    };

    it('should keep the search allowed but hide Read-denied files from results', async () => {
      setupDenyScenario(['Read(//opt/workspace/config/db.env)']);
      mockSearchResults();

      const params: GlobToolParams = { pattern: '*', path: tempRootDir };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);

      // The search itself passes: no execution error, and the collector ran.
      // 検索自体は通る（実行エラーなし、収集処理も実行された）。禁止ファイルだけが結果から消える。
      // 【補足】検索全体を拒否せず「見せない」だけにすることで、他の正当な結果は LLM に届く。
      expect(result.error).toBeUndefined();
      expect(globUtils.glob).toHaveBeenCalled();

      const globResult = result.returnDisplay as GlobResult;
      expect(globResult.numFiles).toBe(1);
      expect(globResult.filenames.join('\n')).toContain('app.conf');
      expect(globResult.filenames.join('\n')).not.toContain('db.env');
      expect(result.llmContent).toContain('app.conf');
      expect(result.llmContent).not.toContain('db.env');
    });

    it('should keep files the deny rule does not hit', async () => {
      setupDenyScenario(['Read(//opt/workspace/other/secret.txt)']);
      mockSearchResults();

      const params: GlobToolParams = { pattern: '*', path: tempRootDir };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      const globResult = result.returnDisplay as GlobResult;
      expect(globResult.numFiles).toBe(2);
      expect(globResult.filenames.join('\n')).toContain('app.conf');
      expect(globResult.filenames.join('\n')).toContain('db.env');
    });

    it('should leave results untouched when no permission context is configured', async () => {
      setupDenyScenario(undefined);
      mockSearchResults();

      const params: GlobToolParams = { pattern: '*', path: tempRootDir };
      const invocation = globTool.build(params);
      const result = await invocation.execute(abortSignal);

      expect(result.error).toBeUndefined();
      const globResult = result.returnDisplay as GlobResult;
      expect(globResult.numFiles).toBe(2);
    });
  });
});

// 【補足】globGetPath は GlobTool の引数から「実際の検索ルートの絶対パス」を求める関数。
// 権限レイヤーがどのディレクトリをチェックすべきかを知るためにも使われる。
// `~` はホームに展開、省略時はセッションのカレントディレクトリ、相対パスはそこからの解決、絶対パスはそのまま。
describe('globGetPath', () => {
  beforeEach(() => resetShellCwd('/session'));
  afterEach(() => resetShellCwd());

  it('expands home paths', () => {
    expect(globGetPath({ pattern: '*', path: '~' })).toBe(os.homedir());
  });
  it('uses the current session directory by default', () => {
    expect(globGetPath({ pattern: '*' })).toBe('/session');
  });
  it('resolves relative paths against the current directory', () => {
    expect(globGetPath({ pattern: '*', path: 'sub/dir' })).toBe(
      path.resolve('/session', 'sub/dir'),
    );
  });
  it('preserves an explicit absolute search root', () => {
    expect(globGetPath({ pattern: '*', path: '/abs/dir' })).toBe('/abs/dir');
  });
});

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import { FileSearchFactory, AbortError, filter } from './fileSearch.js';
import {
  createTmpDir,
  cleanupTmpDir,
} from '../../test-utils/file-system-test-helpers.js';
import * as gitFileList from './gitFileList.js';
import { BRAND_IGNORE_FILE_NAME } from '../../config/constants.js';
import { FileDiscoveryService } from '../../services/fileDiscoveryService.js';
import { escapePath } from '../paths.js';

// 【補足】このファイルの役割: fileSearch.ts の FileSearchFactory / RecursiveFileSearch /
// DirectoryFileSearch / filter() の単体テスト。FileSearch は CLI の @ ファイル補完
// （packages/cli 側の useAtCompletion フック等）から呼ばれ、入力文字列に合うパス候補を返す。
// 2 種類の実装がある:
//   - RecursiveFileSearch（enableRecursiveFileSearch=true）: プロジェクト全体のファイル一覧を
//     最初に作り（Git なら git ls-files、そうでなければ ripgrep --files）、fzf であいまい検索する
//   - DirectoryFileSearch（false）: パターンのディレクトリ 1 階層だけを crawl() して glob で絞る
// 多くのテストは '.git': {}（中身が空の .git）を作るが、これは本物のリポジトリではないため
// git ls-files は失敗し、ripgrep による列挙にフォールバックする点に注意。
// 結果の並び: ディレクトリ（浅い順→名前順、末尾 '/'）が先、続いてファイル（名前順）。
// search('') は内部で '*'（全件）として扱われる。

describe('FileSearch', () => {
  let tmpDir: string;
  afterEach(async () => {
    if (tmpDir) {
      await cleanupTmpDir(tmpDir);
    }
    vi.restoreAllMocks();
  });

  // 【補足】ここから数件は crawler.test.ts と同じ ignore シナリオを、検索結果の「完全一致」（toEqual）で
  // 確認する。crawler と違い FileSearch は最終段で getPathFilter() を適用するので、
  // 除外ファイルが本当に含まれないことまで検証できる。
  it('should use .geminiignore rules', async () => {
    tmpDir = await createTmpDir({
      [BRAND_IGNORE_FILE_NAME]: 'dist/',
      dist: ['ignored.js'],
      src: ['not-ignored.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: true,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual([
      'src/',
      BRAND_IGNORE_FILE_NAME,
      'src/not-ignored.js',
    ]);
  });

  it('should combine .gitignore and .geminiignore rules', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': 'dist/',
      [BRAND_IGNORE_FILE_NAME]: 'build/',
      dist: ['ignored-by-git.js'],
      build: ['ignored-by-gemini.js'],
      src: ['not-ignored.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: true,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual([
      'src/',
      '.gitignore',
      BRAND_IGNORE_FILE_NAME,
      'src/not-ignored.js',
    ]);
  });

  it('should use ignoreDirs option', async () => {
    tmpDir = await createTmpDir({
      logs: ['some.log'],
      src: ['main.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: ['logs'],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual(['src/', 'src/main.js']);
  });

  it('should handle negated directories', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': ['build/**', '!build/public', '!build/public/**'].join(
        '\n',
      ),
      build: {
        'private.js': '',
        public: ['index.html'],
      },
      src: ['main.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual([
      'build/',
      'build/public/',
      'src/',
      '.gitignore',
      'build/public/index.html',
      'src/main.js',
    ]);
  });

  // 【補足】'*' を含むパターンは fzf ではなく picomatch による glob マッチ（filter()）で絞り込まれる。
  it('should filter results with a search pattern', async () => {
    tmpDir = await createTmpDir({
      src: {
        'main.js': '',
        'util.ts': '',
        'style.css': '',
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('**/*.js');

    expect(results).toEqual(['src/main.js']);
  });

  it('should handle root-level file negation', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': ['*.mk', '!Foo.mk'].join('\n'),
      'bar.mk': '',
      'Foo.mk': '',
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual(['.gitignore', 'Foo.mk']);
  });

  it('should handle directory negation with glob', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': [
        'third_party/**',
        '!third_party/foo',
        '!third_party/foo/bar',
        '!third_party/foo/bar/baz_buffer',
      ].join('\n'),
      third_party: {
        foo: {
          bar: {
            baz_buffer: '',
          },
        },
        ignore_this: '',
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual([
      'third_party/',
      'third_party/foo/',
      'third_party/foo/bar/',
      '.gitignore',
      'third_party/foo/bar/baz_buffer',
    ]);
  });

  it('should correctly handle negated patterns in .gitignore', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': ['dist/**', '!dist/keep.js'].join('\n'),
      dist: ['ignore.js', 'keep.js'],
      src: ['main.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual([
      'dist/',
      'src/',
      '.gitignore',
      'dist/keep.js',
      'src/main.js',
    ]);
  });

  // New test cases start here
  // ここから新しいテストケース

  it('should initialize correctly when ignore files are missing', async () => {
    tmpDir = await createTmpDir({
      src: ['file1.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: true,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    // Expect no errors to be thrown during initialization
    // 初期化中に例外が投げられないことを期待する
    await expect(fileSearch.initialize()).resolves.toBeUndefined();
    const results = await fileSearch.search('');
    expect(results).toEqual(['src/', 'src/file1.js']);
  });

  it('should respect maxResults option in search', async () => {
    tmpDir = await createTmpDir({
      src: {
        'file1.js': '',
        'file2.js': '',
        'file3.js': '',
        'file4.js': '',
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('**/*.js', { maxResults: 2 });

    expect(results).toEqual(['src/file1.js', 'src/file2.js']); // Assuming alphabetical sort （アルファベット順の並びを前提とする）
  });

  // 【補足】'*' を含まないパターンは fzf（あいまい検索ライブラリ）で照合される。
  // 'sst' は "src/style.css" の文字を順に拾える（s..s..t）ため一致する。
  it('should use fzf for fuzzy matching when pattern does not contain wildcards', async () => {
    tmpDir = await createTmpDir({
      src: {
        'main.js': '',
        'util.ts': '',
        'style.css': '',
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('sst');

    expect(results).toEqual(['src/style.css']);
  });

  // 【補足】enableFuzzySearch=false では fzf を作らず、picomatch の contains（部分一致）で照合する。
  // そのため 'fle' は連続した文字列として含む flexible.js だけに一致し、file1.js には一致しない。
  // 次のテスト（true の場合）では fzf により file1.js も一致する点と対比している。
  it('should not use fzf for fuzzy matching when enableFuzzySearch is false', async () => {
    tmpDir = await createTmpDir({
      src: {
        'file1.js': '',
        'flexible.js': '',
        'other.ts': '',
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: false,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('fle');

    expect(results).toEqual(['src/flexible.js']);
  });

  it('should use fzf for fuzzy matching when enableFuzzySearch is true', async () => {
    tmpDir = await createTmpDir({
      src: {
        'file1.js': '',
        'flexible.js': '',
        'other.ts': '',
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('fle');

    expect(results).toEqual(
      expect.arrayContaining(['src/file1.js', 'src/flexible.js']),
    );
  });

  // 【補足】fzf の並び順（スコアが同点のときのタイブレーカー）の検証。fileSearch.ts の rebuildIndex() で
  // byBasenamePrefix（ファイル名の先頭で一致するものを優先）→ byMatchPosFromEnd（パス末尾に近い一致を優先）
  // → byLengthAsc（短いパスを優先）の順に指定されている。補完候補の先頭にユーザーが欲しいものを出すため。
  it('should prioritize filenames closer to the end of the path and shorter paths', async () => {
    tmpDir = await createTmpDir({
      src: {
        'hooks.ts': '',
        hooks: {
          'index.ts': '',
        },
        utils: {
          'hooks.tsx': '',
        },
        'hooks-dev': {
          'test.ts': '',
        },
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('hooks');

    // The order should prioritize matches closer to the end and shorter strings.
    // FZF matches right-to-left.
    //
    // 日本語
    // 並び順は「パス末尾に近い一致」と「短い文字列」を優先するはず。
    // FZF は右から左へ照合する（forward: false 指定）。
    expect(results[0]).toBe('src/hooks/');
    expect(results[1]).toBe('src/hooks.ts');
    expect(results[2]).toBe('src/utils/hooks.tsx');
    expect(results[3]).toBe('src/hooks-dev/');
    expect(results[4]).toBe('src/hooks/index.ts');
    expect(results[5]).toBe('src/hooks-dev/test.ts');
  });
  it('should return empty array when no matches are found', async () => {
    tmpDir = await createTmpDir({
      src: ['file1.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('nonexistent-file.xyz');

    expect(results).toEqual([]);
  });

  // 【補足】filter() は 1000 件ごとに setImmediate でイベントループに制御を返し、そのたびに
  // signal.aborted を確認する。ユーザーが入力を続けて古い検索が不要になったとき、
  // 途中で打ち切れる（AbortError を投げる）ことを検証する。
  it('should throw AbortError when filter is aborted', async () => {
    const controller = new AbortController();
    const dummyPaths = Array.from({ length: 5000 }, (_, i) => `file${i}.js`); // Large array to ensure yielding （途中で制御を返す（yield）ことを確実にするための大きな配列）

    const filterPromise = filter(dummyPaths, '*.js', controller.signal);

    // Abort after a short delay to ensure filter has started
    // filter が動き始めたことを確実にするため、少し遅らせてから中断する
    setTimeout(() => controller.abort(), 1);

    await expect(filterPromise).rejects.toThrow(AbortError);
  });

  // 【補足】initialize() 前に search() を呼ぶと明示的なエラーになること（呼び出し順の誤りを早期に検出）。
  it('should throw an error if search is called before initialization', async () => {
    tmpDir = await createTmpDir({});
    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await expect(fileSearch.search('')).rejects.toThrow(
      'Engine not initialized. Call initialize() first.',
    );
  });

  it('should handle empty or commented-only ignore files', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': '# This is a comment\n\n   \n',
      src: ['main.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual(['src/', '.gitignore', 'src/main.js']);
  });

  it('should always ignore the .git directory', async () => {
    tmpDir = await createTmpDir({
      '.git': ['config', 'HEAD'],
      src: ['main.js'],
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false, // Explicitly disable .gitignore to isolate this rule （このルールだけを切り出して検証するため .gitignore を明示的に無効化）
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();
    const results = await fileSearch.search('');

    expect(results).toEqual(['src/', 'src/main.js']);
  });

  // 【補足】it.each は同じテストを引数違いで複数回実行する（JUnit の @ParameterizedTest 相当）。
  // git ls-files が「異常終了」または「タイムアウト（AbortError）」で失敗しても、
  // ripgrep による列挙にフォールバックして検索できることを確認する。
  // listGitFiles は vi.spyOn(...).mockRejectedValue で常に失敗するよう差し替えている。
  it.each([
    new Error('git ls-files exited with code 128'),
    Object.assign(new Error('git ls-files timed out'), {
      name: 'AbortError',
    }),
  ])(
    'should fall back to ripgrep when tracked Git listing fails',
    async (error) => {
      tmpDir = await createTmpDir({
        '.git': {},
        'PreviewFragment.kt': '',
      });
      vi.spyOn(gitFileList, 'listGitFiles').mockRejectedValue(error);

      const fileSearch = FileSearchFactory.create({
        projectRoot: tmpDir,
        fileDiscoveryService: new FileDiscoveryService(tmpDir, {
          respectGitIgnore: true,
          respectBrandIgnore: false,
        }),
        ignoreDirs: [],
        cache: false,
        cacheTtl: 0,
        enableRecursiveFileSearch: true,
        enableFuzzySearch: true,
        respectGitIgnore: true,
      });

      await fileSearch.initialize();

      expect(await fileSearch.search('PreviewFragment')).toContain(
        'PreviewFragment.kt',
      );
    },
  );

  // 【補足】追跡済み取得は成功、未追跡取得（--others）だけ失敗させるモック。バックグラウンド取得の失敗で
  // 既存の索引が壊れないこと、未追跡取得が '--others --exclude-standard' 引数で呼ばれたことを確認する。
  // setImmediate を 1 回待つのは、バックグラウンドの Promise（失敗処理）を先に進めるため。
  it('should keep the tracked index when background untracked listing fails', async () => {
    tmpDir = await createTmpDir({ '.git': {}, 'Tracked.kt': '' });
    vi.spyOn(gitFileList, 'listGitFiles').mockImplementation(
      async ({ args }) => {
        if (args.includes('--others')) {
          throw new Error('untracked listing failed');
        }
        return ['Tracked.kt'];
      },
    );

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
      respectGitIgnore: true,
    });

    await fileSearch.initialize();
    await new Promise((resolve) => setImmediate(resolve));

    expect(await fileSearch.search('Tracked')).toContain('Tracked.kt');
    expect(gitFileList.listGitFiles).toHaveBeenCalledWith(
      expect.objectContaining({ args: ['--others', '--exclude-standard'] }),
    );
  });

  // 【補足】大規模リポジトリ想定のテスト。10 万件の追跡済みファイルを返すモックで、
  //   1. 非推奨（@deprecated）の maxFiles: 1 を指定しても候補が切り詰められないこと
  //   2. 索引構築中に setImmediate でイベントループへ制御を返している（eventLoopYielded=true）こと
  //      ＝ CLI の UI が固まらないこと
  // を確認する。
  it('should index 100000 candidates without honoring maxFiles', async () => {
    const trackedFiles = Array.from(
      { length: 100000 },
      (_, index) => `generated/file-${index}.xml`,
    );
    trackedFiles.push('src/main/PreviewFragment.kt');
    vi.spyOn(gitFileList, 'listGitFiles').mockImplementation(
      async ({ args }) => (args.includes('--others') ? [] : trackedFiles),
    );

    tmpDir = await createTmpDir({ '.git': {} });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
      maxFiles: 1,
      respectGitIgnore: false,
    });

    let eventLoopYielded = false;
    setImmediate(() => {
      eventLoopYielded = true;
    });
    await fileSearch.initialize();
    const results = await fileSearch.search('PreviewFragment');

    expect(eventLoopYielded).toBe(true);
    expect(results).toContain('src/main/PreviewFragment.kt');
    expect(gitFileList.listGitFiles).toHaveBeenCalledWith(
      expect.objectContaining({ args: ['--recurse-submodules'] }),
    );
  });

  // 【補足】search() に渡した AbortSignal で検索を中断できること（filter() 内の中断チェックを経由）。
  it('should be cancellable via AbortSignal', async () => {
    const largeDir: Record<string, string> = {};
    for (let i = 0; i < 100; i++) {
      largeDir[`file${i}.js`] = '';
    }
    tmpDir = await createTmpDir(largeDir);

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();

    const controller = new AbortController();
    const searchPromise = fileSearch.search('**/*.js', {
      signal: controller.signal,
    });

    // Yield to allow the search to start before aborting.
    // 中断する前に検索が始まるよう、いったんイベントループに制御を返す
    await new Promise((resolve) => setImmediate(resolve));

    controller.abort();

    await expect(searchPromise).rejects.toThrow(AbortError);
  });

  // 【補足】ResultCache の「接頭辞クエリの結果から絞り込む」最適化（result-cache.ts 参照）が、
  // 結果の正しさを損なわないことを確認する。'src/**' の結果を起点に 'src/**/*.js' を絞り込む。
  it('should leverage ResultCache for bestBaseQuery optimization', async () => {
    tmpDir = await createTmpDir({
      src: {
        'foo.js': '',
        'bar.ts': '',
        nested: {
          'baz.js': '',
        },
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      // 【注意: 実装との差異】下の行末コメントは「このテストでキャッシュを有効化」とあるが、options.cache を
      // 参照するのは DirectoryFileSearch（crawl キャッシュ）だけで、RecursiveFileSearch の ResultCache は
      // この値に関係なく常に使われる。
      cache: true, // Enable caching for this test （このテストではキャッシュを有効にする）
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();

    // Perform a broad search to prime the cache
    // 広い検索を行ってキャッシュを温める（prime）
    const broadResults = await fileSearch.search('src/**');
    expect(broadResults).toEqual([
      'src/',
      'src/nested/',
      'src/bar.ts',
      'src/foo.js',
      'src/nested/baz.js',
    ]);

    // Perform a more specific search that should leverage the broad search's cached results
    // 広い検索のキャッシュ結果を活用するはずの、より具体的な検索を行う
    const specificResults = await fileSearch.search('src/**/*.js');
    expect(specificResults).toEqual(['src/foo.js', 'src/nested/baz.js']);

    // Although we can't directly inspect ResultCache.hits/misses from here,
    // the correctness of specificResults after a broad search implicitly
    // verifies that the caching mechanism, including bestBaseQuery, is working.
    //
    // 日本語
    // ここから ResultCache の hits/misses を直接調べることはできないが、
    // 広い検索の後の specificResults が正しいことで、bestBaseQuery を含む
    // キャッシュの仕組みが機能していることを間接的に検証している。
  });

  // 【補足】スマートケース（smart-case）: パターンがすべて小文字なら大文字小文字を区別せず、
  // 大文字を含めば区別する（ripgrep や vim と同じ流儀）。fzf 経由でも glob 経由でも同じ挙動になることを確認する。
  // fzf ではまず区別なしで候補を出し、その後 filterCaseSensitiveSubsequence() で区別ありに絞り込む。
  it('should use smart-case matching', async () => {
    tmpDir = await createTmpDir({
      'PreviewFragment.kt': '',
      'play_preview_fragment.xml': '',
      'previewfragment.txt': '',
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();

    let results = await fileSearch.search('previewfragment');
    expect(results).toHaveLength(3);
    expect(results).toEqual(
      expect.arrayContaining([
        'PreviewFragment.kt',
        'play_preview_fragment.xml',
        'previewfragment.txt',
      ]),
    );

    results = await fileSearch.search('PreviewFragment');
    expect(results).toEqual(['PreviewFragment.kt']);

    results = await fileSearch.search('Preview*.kt');
    expect(results).toEqual(['PreviewFragment.kt']);
  });

  // 【補足】ResultCache が完全一致（isExactMatch=true）で結果を返した場合も、maxResults による
  // 件数制限が適用されること（キャッシュ経路で制限が抜け落ちる回帰を防ぐ）。
  it('should respect maxResults even when the cache returns an exact match', async () => {
    tmpDir = await createTmpDir({
      'file1.js': '',
      'file2.js': '',
      'file3.js': '',
      'file4.js': '',
      'file5.js': '',
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: true, // Ensure caching is enabled （キャッシュを確実に有効にする）
      cacheTtl: 10000,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();

    // 1. Perform a broad search to populate the cache with an exact match.
    // 1. 広い検索を行い、完全一致のキャッシュエントリを作る
    const initialResults = await fileSearch.search('*.js');
    expect(initialResults).toEqual([
      'file1.js',
      'file2.js',
      'file3.js',
      'file4.js',
      'file5.js',
    ]);

    // 2. Perform the same search again, but this time with a maxResults limit.
    // 2. 同じ検索をもう一度、今度は maxResults の上限付きで行う
    const limitedResults = await fileSearch.search('*.js', { maxResults: 2 });

    // 3. Assert that the maxResults limit was respected, even with a cache hit.
    // 3. キャッシュヒット時でも maxResults の上限が守られたことを確認する
    expect(limitedResults).toEqual(['file1.js', 'file2.js']);
  });

  it('should handle file paths with special characters that need escaping', async () => {
    tmpDir = await createTmpDir({
      src: {
        'file with (special) chars.txt': '',
        'another-file.txt': '',
      },
    });

    const fileSearch = FileSearchFactory.create({
      projectRoot: tmpDir,
      fileDiscoveryService: new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      }),
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
    });

    await fileSearch.initialize();

    // Search for the file using a pattern that contains special characters.
    // The `unescapePath` function should handle the escaped path correctly.
    //
    // 日本語
    // 特殊文字を含むパターンでファイルを検索する。
    // `unescapePath` 関数がエスケープされたパスを正しく元に戻すはず。
    // 【補足】CLI の @ 補完では空白や括弧を含むパスが 'file\ with\ \(special\)...' のように
    // バックスラッシュでエスケープされて入力されるため、search() 冒頭で unescapePath() して照合する。
    const searchPattern = escapePath('src/file with (special) chars.txt');
    const results = await fileSearch.search(searchPattern);

    expect(results.map((r) => path.normalize(r))).toEqual([
      path.normalize('src/file with (special) chars.txt'),
    ]);
  });

  // 【補足】enableRecursiveFileSearch=false のときの DirectoryFileSearch の検証。
  // パターンのディレクトリ部分（例 'src/*.js' → 'src'、'src/' → 'src/'）だけを maxDepth: 0 で crawl() し、
  // glob で絞ってから getFileFilter() で ignore 対象を除く。サブディレクトリの中身は返さない。
  describe('DirectoryFileSearch', () => {
    it('should search for files in the current directory', async () => {
      tmpDir = await createTmpDir({
        'file1.js': '',
        'file2.ts': '',
        'file3.js': '',
      });

      const fileSearch = FileSearchFactory.create({
        projectRoot: tmpDir,
        fileDiscoveryService: new FileDiscoveryService(tmpDir, {
          respectGitIgnore: false,
          respectBrandIgnore: false,
        }),
        ignoreDirs: [],
        cache: false,
        cacheTtl: 0,
        enableRecursiveFileSearch: false,
        enableFuzzySearch: true,
      });

      await fileSearch.initialize();
      const results = await fileSearch.search('*.js');
      expect(results).toEqual(['file1.js', 'file3.js']);
    });

    it('should search for files in a subdirectory', async () => {
      tmpDir = await createTmpDir({
        'file1.js': '',
        src: {
          'file2.js': '',
          'file3.ts': '',
        },
      });

      const fileSearch = FileSearchFactory.create({
        projectRoot: tmpDir,
        fileDiscoveryService: new FileDiscoveryService(tmpDir, {
          respectGitIgnore: false,
          respectBrandIgnore: false,
        }),
        ignoreDirs: [],
        cache: false,
        cacheTtl: 0,
        enableRecursiveFileSearch: false,
        enableFuzzySearch: true,
      });

      await fileSearch.initialize();
      const results = await fileSearch.search('src/*.js');
      expect(results).toEqual(['src/file2.js']);
    });

    it('should list all files in a directory', async () => {
      tmpDir = await createTmpDir({
        'file1.js': '',
        src: {
          'file2.js': '',
          'file3.ts': '',
        },
      });

      const fileSearch = FileSearchFactory.create({
        projectRoot: tmpDir,
        fileDiscoveryService: new FileDiscoveryService(tmpDir, {
          respectGitIgnore: false,
          respectBrandIgnore: false,
        }),
        ignoreDirs: [],
        cache: false,
        cacheTtl: 0,
        enableRecursiveFileSearch: false,
        enableFuzzySearch: true,
      });

      await fileSearch.initialize();
      const results = await fileSearch.search('src/');
      expect(results).toEqual(['src/file2.js', 'src/file3.ts']);
    });

    it('should respect ignore rules', async () => {
      tmpDir = await createTmpDir({
        '.git': {},
        '.gitignore': '*.js',
        'file1.js': '',
        'file2.ts': '',
      });

      const fileSearch = FileSearchFactory.create({
        projectRoot: tmpDir,
        fileDiscoveryService: new FileDiscoveryService(tmpDir, {
          respectGitIgnore: true,
          respectBrandIgnore: false,
        }),
        ignoreDirs: [],
        cache: false,
        cacheTtl: 0,
        enableRecursiveFileSearch: false,
        enableFuzzySearch: true,
      });

      await fileSearch.initialize();
      const results = await fileSearch.search('*');
      expect(results).toEqual(['.gitignore', 'file2.ts']);
    });
  });
});

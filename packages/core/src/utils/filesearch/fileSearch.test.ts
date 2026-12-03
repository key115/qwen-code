/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  FileSearchFactory,
  AbortError,
  filter,
  type FileSearchOptions,
} from './fileSearch.js';
import {
  createTmpDir,
  cleanupTmpDir,
  type FileSystemStructure,
} from '../../test-utils/file-system-test-helpers.js';

// 【補足】このファイルの役割: fileSearch.ts（@ 補完などで使うワークスペース内ファイル検索エンジン）の結合テスト。
// FileSearchFactory.create() は設定に応じて 2 種類の実装を返す:
// - RecursiveFileSearch（enableRecursiveFileSearch=true）: crawler.ts で全ファイルをクロールし、
//   glob パターンなら picomatch、それ以外は fzf（あいまい検索）で絞り込む。ResultCache で結果を再利用。
// - DirectoryFileSearch（false）: 指定ディレクトリ直下だけを読む軽量版。
// 各テストは createTmpDir() で実ファイルを一時ディレクトリに作り、ignore ルール・パターン絞り込み・
// maxResults・中断（AbortSignal）・キャッシュ・大文字小文字無視・後始末（dispose）を検証する。
// 【補足】期待値の並び順は fileSearch.ts の filter() のソート規則に従う:
// ディレクトリ（末尾 '/'）が先、その後は単純な文字列比較（'.' は英字より前なので '.gitignore' が 'src/...' より前）。

describe('FileSearch', () => {
  let tmpDir: string;
  afterEach(async () => {
    if (tmpDir) {
      await cleanupTmpDir(tmpDir);
    }
    vi.restoreAllMocks();
  });

  /** Writes `files` to a fresh tmpDir and creates an uninitialized search over it. （`files` を新しい一時ディレクトリに書き出し、その上に未初期化の検索エンジンを作る。） */
  // 【補足】既定ではキャッシュ無効・ignore ファイル無効・再帰検索とあいまい検索は有効。
  // 各テストは options で必要な設定だけ上書きする（スプレッド構文 `...options` で後勝ち）。
  // init は create + initialize()（クロール実行）、search は init + search() をまとめたヘルパー。
  const create = async (
    files: FileSystemStructure,
    options: Partial<FileSearchOptions> = {},
  ) => {
    tmpDir = await createTmpDir(files);
    return FileSearchFactory.create({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: false,
      ignoreDirs: [],
      cache: false,
      cacheTtl: 0,
      enableRecursiveFileSearch: true,
      enableFuzzySearch: true,
      ...options,
    });
  };
  const init = async (
    files: FileSystemStructure,
    options?: Partial<FileSearchOptions>,
  ) => {
    const fileSearch = await create(files, options);
    await fileSearch.initialize();
    return fileSearch;
  };
  const search = async (
    files: FileSystemStructure,
    pattern: string,
    options?: Partial<FileSearchOptions>,
  ) => (await init(files, options)).search(pattern);

  // 【補足】空パターン '' は全件一致（'*' 扱い）。dist/ が .qwenignore で除外され、
  // ディレクトリ自体も配下のファイルも結果に出ないことを確認する。
  it('should use .qwenignore rules', async () => {
    const results = await search(
      { '.qwenignore': 'dist/', dist: ['ignored.js'], src: ['not-ignored.js'] },
      '',
      { useQwenignore: true },
    );
    expect(results).toEqual(['src/', '.qwenignore', 'src/not-ignored.js']);
  });

  it('should combine .gitignore and .qwenignore rules', async () => {
    const results = await search(
      {
        '.gitignore': 'dist/',
        '.qwenignore': 'build/',
        dist: ['ignored-by-git.js'],
        build: ['ignored-by-gemini.js'],
        src: ['not-ignored.js'],
      },
      '',
      { useGitignore: true, useQwenignore: true },
    );
    expect(results).toEqual([
      'src/',
      '.gitignore',
      '.qwenignore',
      'src/not-ignored.js',
    ]);
  });

  it('should use ignoreDirs option', async () => {
    const results = await search({ logs: ['some.log'], src: ['main.js'] }, '', {
      ignoreDirs: ['logs'],
    });
    expect(results).toEqual(['src/', 'src/main.js']);
  });

  // 【補足】gitignore の否定パターン（'!'）の扱い。'build/**' で配下を除外しつつ、
  // '!build/public' と '!build/public/**' で public 以下だけ除外を解除する。
  // build/ ディレクトリ自体は（public を含むので）結果に残るが、private.js は除外される。
  it('should handle negated directories', async () => {
    const results = await search(
      {
        '.gitignore': ['build/**', '!build/public', '!build/public/**'].join(
          '\n',
        ),
        build: { 'private.js': '', public: ['index.html'] },
        src: ['main.js'],
      },
      '',
      { useGitignore: true },
    );
    expect(results).toEqual([
      'build/',
      'build/public/',
      'src/',
      '.gitignore',
      'build/public/index.html',
      'src/main.js',
    ]);
  });

  it('should filter results with a search pattern', async () => {
    const results = await search(
      { src: { 'main.js': '', 'util.ts': '', 'style.css': '' } },
      '**/*.js',
    );
    expect(results).toEqual(['src/main.js']);
  });

  // 【補足】ルート直下のファイルに対する否定: '*.mk' で除外、'!Foo.mk' で Foo.mk だけ戻す。
  it('should handle root-level file negation', async () => {
    const results = await search(
      {
        '.gitignore': ['*.mk', '!Foo.mk'].join('\n'),
        'bar.mk': '',
        'Foo.mk': '',
      },
      '',
      { useGitignore: true },
    );
    expect(results).toEqual(['.gitignore', 'Foo.mk']);
  });

  // 【補足】深い階層の否定。親ディレクトリを 1 段ずつ否定しないと子に到達できない、という
  // gitignore の仕様どおりに、指定したパスだけが残り ignore_this は除外されることを確認する。
  it('should handle directory negation with glob', async () => {
    const results = await search(
      {
        '.gitignore': [
          'third_party/**',
          '!third_party/foo',
          '!third_party/foo/bar',
          '!third_party/foo/bar/baz_buffer',
        ].join('\n'),
        third_party: { foo: { bar: { baz_buffer: '' } }, ignore_this: '' },
      },
      '',
      { useGitignore: true },
    );
    expect(results).toEqual([
      'third_party/',
      'third_party/foo/',
      'third_party/foo/bar/',
      '.gitignore',
      'third_party/foo/bar/baz_buffer',
    ]);
  });

  it('should correctly handle negated patterns in .gitignore', async () => {
    const results = await search(
      {
        '.gitignore': ['dist/**', '!dist/keep.js'].join('\n'),
        dist: ['ignore.js', 'keep.js'],
        src: ['main.js'],
      },
      '',
      { useGitignore: true },
    );
    expect(results).toEqual([
      'dist/',
      'src/',
      '.gitignore',
      'dist/keep.js',
      'src/main.js',
    ]);
  });

  it('should initialize correctly when ignore files are missing', async () => {
    const fileSearch = await create(
      { src: ['file1.js'] },
      { useGitignore: true, useQwenignore: true },
    );
    // No errors are thrown during initialization.
    // 初期化中にエラーが投げられないこと（.gitignore / .qwenignore が無くても正常に動く）。
    await expect(fileSearch.initialize()).resolves.toBeUndefined();
    const results = await fileSearch.search('');
    expect(results).toEqual(['src/', 'src/file1.js']);
  });

  it('should respect maxResults option in search', async () => {
    const fileSearch = await init({
      src: { 'file1.js': '', 'file2.js': '', 'file3.js': '', 'file4.js': '' },
    });
    const results = await fileSearch.search('**/*.js', { maxResults: 2 });
    expect(results).toEqual(['src/file1.js', 'src/file2.js']); // Assuming alphabetical sort （アルファベット順にソートされる前提）
  });

  // 【補足】'*' を含まないパターンは fzf のあいまい検索になる。'sst' は s-t-y-l-e の飛び飛びの一致で
  // style.css にマッチする（picomatch の glob 一致では見つからない）。
  it('should use fzf for fuzzy matching when pattern does not contain wildcards', async () => {
    const results = await search(
      { src: { 'main.js': '', 'util.ts': '', 'style.css': '' } },
      'sst',
    );
    expect(results).toEqual(['src/style.css']);
  });

  const fuzzyFiles = {
    src: { 'file1.js': '', 'flexible.js': '', 'other.ts': '' },
  };

  // 【補足】あいまい検索を無効にすると picomatch の部分一致（contains）になり、'fle' を文字列として含む
  // flexible.js だけがヒットする。有効時（次のテスト）は f-l-e の飛び飛びで file1.js にもヒットする。
  it('should not use fzf for fuzzy matching when enableFuzzySearch is false', async () => {
    const results = await search(fuzzyFiles, 'fle', {
      enableFuzzySearch: false,
    });
    expect(results).toEqual(['src/flexible.js']);
  });

  it('should use fzf for fuzzy matching when enableFuzzySearch is true', async () => {
    const results = await search(fuzzyFiles, 'fle');
    expect(results).toEqual(
      expect.arrayContaining(['src/file1.js', 'src/flexible.js']),
    );
  });

  it('should return empty array when no matches are found', async () => {
    const results = await search({ src: ['file1.js'] }, 'nonexistent-file.xyz');
    expect(results).toEqual([]);
  });

  // 【補足】filter() は 1000 件ごとに setImmediate でイベントループに処理を譲り、そのたびに
  // signal の中断を確認する。5000 件あれば途中で譲るので、1ms 後の abort() が間に合い AbortError になる。
  // 入力が変わるたびに古い検索を打ち切り、UI を固まらせないための仕組み。
  it('should throw AbortError when filter is aborted', async () => {
    const controller = new AbortController();
    const dummyPaths = Array.from({ length: 5000 }, (_, i) => `file${i}.js`); // Large array to ensure yielding （確実に途中で処理を譲らせるための大きな配列）

    const filterPromise = filter(dummyPaths, '*.js', controller.signal);

    // Abort after a short delay to ensure filter has started
    // filter が開始していることを確実にするため、少し遅らせて中断する
    setTimeout(() => controller.abort(), 1);

    await expect(filterPromise).rejects.toThrow(AbortError);
  });

  // 【補足】initialize()（クロール）前に search() を呼ぶのは呼び出し側のバグなので、明確なエラーで知らせる。
  it('should throw an error if search is called before initialization', async () => {
    const fileSearch = await create({});
    await expect(fileSearch.search('')).rejects.toThrow(
      'Engine not initialized. Call initialize() first.',
    );
  });

  it('should handle empty or commented-only ignore files', async () => {
    const results = await search(
      { '.gitignore': '# This is a comment\n\n   \n', src: ['main.js'] },
      '',
      { useGitignore: true },
    );
    expect(results).toEqual(['src/', '.gitignore', 'src/main.js']);
  });

  it('should always ignore the .git directory', async () => {
    const results = await search(
      { '.git': ['config', 'HEAD'], src: ['main.js'] },
      '',
      { useGitignore: false }, // Explicitly disable .gitignore to isolate this rule （このルールだけを切り出して検証するため .gitignore を明示的に無効化する）
    );
    expect(results).toEqual(['src/', 'src/main.js']);
  });

  it('should be cancellable via AbortSignal', async () => {
    const largeDir: Record<string, string> = {};
    for (let i = 0; i < 100; i++) {
      largeDir[`file${i}.js`] = '';
    }
    const fileSearch = await init(largeDir);

    const controller = new AbortController();
    const searchPromise = fileSearch.search('**/*.js', {
      signal: controller.signal,
    });

    // Yield to allow the search to start before aborting.
    // 中断する前に、検索が開始できるようイベントループに一度処理を譲る。
    await new Promise((resolve) => setImmediate(resolve));

    controller.abort();

    await expect(searchPromise).rejects.toThrow(AbortError);
  });

  it('should leverage ResultCache for bestBaseQuery optimization', async () => {
    const fileSearch = await init(
      { src: { 'foo.js': '', 'bar.ts': '', nested: { 'baz.js': '' } } },
      { cache: true },
    );

    // Perform a broad search to prime the cache
    // 広い検索を実行してキャッシュを温めておく（prime）
    const broadResults = await fileSearch.search('src/**');
    expect(broadResults).toEqual([
      'src/',
      'src/nested/',
      'src/bar.ts',
      'src/foo.js',
      'src/nested/baz.js',
    ]);

    // A more specific search reuses the broad search's cached results. We
    // can't inspect ResultCache.hits/misses here, but correct results after a
    // broad search imply the caching, including bestBaseQuery, works.
    //
    // 日本語
    // より具体的な検索は、広い検索のキャッシュ結果を再利用する。ここでは ResultCache の
    // hits/misses を直接確認できないが、広い検索の後に正しい結果が得られれば、
    // bestBaseQuery（接頭辞が一致するキャッシュ済みクエリ）を含むキャッシュ処理が機能していると言える。
    // 【補足】厳密には result-cache.ts は glob クエリでは基点を使わないので、ここでは主に
    // 「キャッシュ有効時でも結果が壊れないこと」を確認している【推測】。
    const specificResults = await fileSearch.search('src/**/*.js');
    expect(specificResults).toEqual(['src/foo.js', 'src/nested/baz.js']);
  });

  it('should be case-insensitive by default', async () => {
    const fileSearch = await init({
      'File1.Js': '',
      'file2.js': '',
      'FILE3.JS': '',
      'other.txt': '',
    });

    // Lowercase, uppercase and mixed-case patterns.
    // 小文字・大文字・大小混在のパターンで試す（picomatch の nocase: true で大文字小文字を無視）。
    for (const pattern of ['file*.js', 'FILE*.JS', 'FiLe*.Js']) {
      const results = await fileSearch.search(pattern);
      expect(results).toHaveLength(3);
      expect(results).toEqual(
        expect.arrayContaining(['File1.Js', 'file2.js', 'FILE3.JS']),
      );
    }
  });

  it('should respect maxResults even when the cache returns an exact match', async () => {
    const fileSearch = await init(
      {
        'file1.js': '',
        'file2.js': '',
        'file3.js': '',
        'file4.js': '',
        'file5.js': '',
      },
      { cache: true, cacheTtl: 10000 },
    );

    // 【補足】キャッシュヒット（isExactMatch=true）の経路で maxResults の適用を忘れると全件が返ってしまう。
    // それを防ぐための回帰テスト。
    // 1. Perform a broad search to populate the cache with an exact match.
    // 1. 広い検索を実行し、完全一致のキャッシュエントリを作る。
    const initialResults = await fileSearch.search('*.js');
    expect(initialResults).toEqual([
      'file1.js',
      'file2.js',
      'file3.js',
      'file4.js',
      'file5.js',
    ]);

    // 2. Perform the same search again, but this time with a maxResults limit.
    // 2. 同じ検索を、今度は maxResults の上限付きでもう一度実行する。
    const limitedResults = await fileSearch.search('*.js', { maxResults: 2 });

    // 3. Assert that the maxResults limit was respected, even with a cache hit.
    // 3. キャッシュヒットした場合でも maxResults の上限が守られることを確認する。
    expect(limitedResults).toEqual(['file1.js', 'file2.js']);
  });

  // 【補足】Windows ではバックスラッシュがパス区切りなのでエスケープの意味が変わるため、スキップする。
  it.skipIf(process.platform === 'win32')(
    'should handle file paths with special characters that need escaping',
    async () => {
      // The pattern escapes the special characters; `unescapePath` must
      // handle the escaped path correctly.
      //
      // 日本語
      // パターンは特殊文字をエスケープしている。`unescapePath` がエスケープ済みのパスを
      // 正しく扱える（バックスラッシュを外せる）必要がある。
      // 【補足】'\\(' は TS の文字列リテラル上のエスケープで、実際の値は '\(' （バックスラッシュ + 括弧）。
      const results = await search(
        {
          src: { 'file with (special) chars.txt': '', 'another-file.txt': '' },
        },
        'src/file with \\(special\\) chars.txt',
      );
      expect(results).toEqual(['src/file with (special) chars.txt']);
    },
  );

  // 【補足】再帰クロールしない軽量実装 DirectoryFileSearch のテスト。パターンのディレクトリ部分
  // （例: 'src/*.js' の 'src'）だけを読み、その直下のファイルから一致するものを返す。
  describe('DirectoryFileSearch', () => {
    const dirSearch = (
      files: FileSystemStructure,
      pattern: string,
      options?: Partial<FileSearchOptions>,
    ) =>
      search(files, pattern, { enableRecursiveFileSearch: false, ...options });

    it('should search for files in the current directory', async () => {
      const results = await dirSearch(
        { 'file1.js': '', 'file2.ts': '', 'file3.js': '' },
        '*.js',
      );
      expect(results).toEqual(['file1.js', 'file3.js']);
    });

    const nested = { 'file1.js': '', src: { 'file2.js': '', 'file3.ts': '' } };

    it('should search for files in a subdirectory', async () => {
      const results = await dirSearch(nested, 'src/*.js');
      expect(results).toEqual(['src/file2.js']);
    });

    it('should list all files in a directory', async () => {
      const results = await dirSearch(nested, 'src/');
      expect(results).toEqual(['src/file2.js', 'src/file3.ts']);
    });

    it('should respect ignore rules', async () => {
      const results = await dirSearch(
        { '.gitignore': '*.js', 'file1.js': '', 'file2.ts': '' },
        '*',
        { useGitignore: true },
      );
      expect(results).toEqual(['.gitignore', 'file2.ts']);
    });
  });

  // 【補足】dispose() は fzf のワーカー（fzfWorkerHandle.ts）などの資源を解放する。
  // `dispose?.()` はオプショナル呼び出し（メソッドが undefined なら呼ばずに undefined を返す）。
  describe('dispose()', () => {
    it('should release fzf handle on dispose', async () => {
      const fileSearch = await init({ src: ['a.ts', 'b.ts'] });
      await expect(fileSearch.dispose?.()).resolves.toBeUndefined();
      // Idempotent
      // 冪等（idempotent）: 2 回呼んでもエラーにならない
      await expect(fileSearch.dispose?.()).resolves.toBeUndefined();
    });

    it('should be a no-op for DirectoryFileSearch', async () => {
      const fileSearch = await init(
        { src: ['a.ts'] },
        { enableRecursiveFileSearch: false },
      );
      // DirectoryFileSearch has no dispose — should be undefined.
      // DirectoryFileSearch には dispose が無い — undefined であるはず（解放すべき資源を持たないため）。
      expect(fileSearch.dispose).toBeUndefined();
    });
  });
});

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as cache from './crawlCache.js';
import { crawl } from './crawler.js';
import {
  createTmpDir,
  cleanupTmpDir,
} from '../../test-utils/file-system-test-helpers.js';
import { loadIgnoreRules, type Ignore } from './ignore.js';
import { BRAND_IGNORE_FILE_NAME } from '../../config/constants.js';
import { FileDiscoveryService } from '../../services/fileDiscoveryService.js';

// 【補足】このファイルの役割: crawler.ts の crawl()（fdir ライブラリでディレクトリを再帰走査し、
// cwd 基準の相対パス一覧を返す関数）の単体テスト。crawl() は fileSearch.ts の FileSearch.initialize()
// から呼ばれ、@ ファイル補完などの候補一覧の元データになる。
// 各テストは createTmpDir() で本物の一時ディレクトリを作り（ファイルシステムはモックしない）、
// FileDiscoveryService → loadIgnoreRules() で ignore ルールを組み立ててから crawl() を実行する。
// 結果の形式: ディレクトリは末尾 '/' 付き（例 'src/'）、ルートは '.'、パス区切りは常に '/'。
// 【補足】crawl() が適用するのは「ディレクトリ単位の除外（getDirectoryFilter）」だけで、
// 個々のファイルの ignore 判定は後段の FileSearch が行う。また検証は expect.arrayContaining
// （＝「少なくともこれらを含む」）なので、除外されたものが「含まれないこと」までは確認していない点に注意。
describe('crawler', () => {
  let tmpDir: string;
  // 【補足】各テスト後に一時ディレクトリを削除し、vi.spyOn で差し替えたスパイを元に戻す。
  afterEach(async () => {
    if (tmpDir) {
      await cleanupTmpDir(tmpDir);
    }
    vi.restoreAllMocks();
  });

  // 【補足】ブランド固有の ignore ファイル（BRAND_IGNORE_FILE_NAME。元は .geminiignore、Qwen では .qwenignore 系）
  // の 'dist/' ルールが読み込まれ、dist ディレクトリの走査が抑止される前提のテスト。
  it('should use .geminiignore rules', async () => {
    tmpDir = await createTmpDir({
      [BRAND_IGNORE_FILE_NAME]: 'dist/',
      dist: ['ignored.js'],
      src: ['not-ignored.js'],
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: false,
      respectBrandIgnore: true,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining([
        '.',
        'src/',
        BRAND_IGNORE_FILE_NAME,
        'src/not-ignored.js',
      ]),
    );
  });

  // 【補足】.gitignore と ブランド ignore の両方のルールが合成されること。
  // '.git': {} で空の .git ディレクトリを作るのは、FileDiscoveryService が Git リポジトリと認識して
  // .gitignore を読むようにするため。
  it('should combine .gitignore and .geminiignore rules', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': 'dist/',
      [BRAND_IGNORE_FILE_NAME]: 'build/',
      dist: ['ignored-by-git.js'],
      build: ['ignored-by-gemini.js'],
      src: ['not-ignored.js'],
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: true,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining([
        '.',
        'src/',
        BRAND_IGNORE_FILE_NAME,
        '.gitignore',
        'src/not-ignored.js',
      ]),
    );
  });

  // 【補足】loadIgnoreRules の第 2 引数 ignoreDirs（設定で指定する追加除外ディレクトリ）が効くこと。
  it('should use ignoreDirs option', async () => {
    tmpDir = await createTmpDir({
      logs: ['some.log'],
      src: ['main.js'],
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: false,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, ['logs']);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', 'src/main.js']),
    );
  });

  // 【補足】否定パターン（'!build/public'）で再包含したディレクトリが走査されること。
  // 'build/**' は "build/" で終わらないためディレクトリ除外に入らず、build/ 自体は走査される。
  // ここが誤って丸ごと除外されると、再包含したはずの build/public/index.html が候補から消える。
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

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining([
        '.',
        'build/',
        'build/public/',
        'src/',
        '.gitignore',
        'build/public/index.html',
        'src/main.js',
      ]),
    );
  });

  // 【補足】ファイル単位のパターン（'*.mk', '!Foo.mk'）は crawl() のディレクトリ除外対象外なので、
  // bar.mk も結果に含まれる（ファイルの除外は後段の FileSearch で行う）。
  it('should handle root-level file negation', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': ['*.mk', '!Foo.mk'].join('\n'),
      'bar.mk': '',
      'Foo.mk': '',
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining(['.', '.gitignore', 'Foo.mk', 'bar.mk']),
    );
  });

  // 【補足】'third_party/**' で全除外しつつ、深い階層のパスを段階的に '!' で再包含するケース。
  // 中間ディレクトリ（foo/, foo/bar/）まで走査されないと、目的のファイルに到達できない。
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

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining([
        '.',
        'third_party/',
        'third_party/foo/',
        'third_party/foo/bar/',
        '.gitignore',
        'third_party/foo/bar/baz_buffer',
      ]),
    );
  });

  it('should correctly handle negated patterns in .gitignore', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': ['dist/**', '!dist/keep.js'].join('\n'),
      dist: ['ignore.js', 'keep.js'],
      src: ['main.js'],
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining([
        '.',
        'dist/',
        'src/',
        '.gitignore',
        'dist/keep.js',
        'src/main.js',
      ]),
    );
  });

  // 【補足】ignore ファイルが 1 つも存在しなくてもエラーにならず全件を返すこと。
  it('should initialize correctly when ignore files are missing', async () => {
    tmpDir = await createTmpDir({
      src: ['file1.js'],
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: true,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });
    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', 'src/file1.js']),
    );
  });

  // 【補足】コメント行（#）や空白行だけの ignore ファイルが、誤って全除外などを引き起こさないこと。
  it('should handle empty or commented-only ignore files', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': '# This is a comment\n\n   \n',
      src: ['main.js'],
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', '.gitignore', 'src/main.js']),
    );
  });

  // 【補足】respectGitIgnore=false でも .git は常に除外される（loadIgnoreRules が必ず '.git/' を追加するため）。
  // .git の中身（オブジェクトファイル等）が補完候補に大量に出るのを防ぐ。
  it('should always ignore the .git directory', async () => {
    tmpDir = await createTmpDir({
      '.git': ['config', 'HEAD'],
      src: ['main.js'],
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: false,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);

    const results = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
    });

    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', 'src/main.js']),
    );
  });

  // 【補足】cache: true のとき crawlCache.ts を使ってクロール結果を再利用する動作の検証。
  // `import * as cache` で取り込んだモジュールの関数を vi.spyOn で監視し、read/write の呼び出し回数で
  // キャッシュヒット/ミスを判定する。TTL はテストを速くするため偽タイマーで進める。
  // 注意: crawl() の cacheTtl は「秒」単位で、内部で * 1000 してミリ秒に変換される。
  describe('with in-memory cache', () => {
    beforeEach(() => {
      cache.clear();
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should hit the cache for subsequent crawls', async () => {
      tmpDir = await createTmpDir({ 'file1.js': '' });
      const service = new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      });
      const ignore = loadIgnoreRules(service, []);
      const options = {
        crawlDirectory: tmpDir,
        cwd: tmpDir,
        ignore,
        cache: true,
        cacheTtl: 10,
      };

      const crawlSpy = vi.spyOn(cache, 'read');

      await crawl(options);
      expect(crawlSpy).toHaveBeenCalledTimes(1);

      await crawl(options);
      expect(crawlSpy).toHaveBeenCalledTimes(2);
      // fdir should not have been called a second time.
      // We can't spy on it directly, but we can check the cache was hit.
      //
      // 日本語
      // 2 回目では fdir（実際のディレクトリ走査）は呼ばれていないはず。
      // fdir を直接スパイできないので、代わりにキャッシュに値が入っている（＝ヒットした）ことを確認する。
      const cacheKey = cache.getCacheKey(
        options.crawlDirectory,
        options.ignore.getFingerprint(),
        undefined,
      );
      expect(cache.read(cacheKey)).toBeDefined();
    });

    // 【補足】ignore ルールの内容（getFingerprint()）はキャッシュキーの一部なので、
    // .gitignore を書き換えると別キーになり、古い結果ではなく再クロール結果が返ることを確認する。
    it('should miss the cache when ignore rules change', async () => {
      tmpDir = await createTmpDir({
        '.git': {},
        '.gitignore': 'a.txt',
        'a.txt': '',
        'b.txt': '',
      });
      const getIgnore = () =>
        loadIgnoreRules(
          new FileDiscoveryService(tmpDir, {
            respectGitIgnore: true,
            respectBrandIgnore: false,
          }),
          [],
        );
      const getOptions = (ignore: Ignore) => ({
        crawlDirectory: tmpDir,
        cwd: tmpDir,
        ignore,
        cache: true,
        cacheTtl: 10000,
      });

      // Initial crawl to populate the cache
      // 最初のクロールでキャッシュを埋める
      const ignore1 = getIgnore();
      const results1 = await crawl(getOptions(ignore1));
      expect(results1).toEqual(
        expect.arrayContaining(['.', '.gitignore', 'b.txt']),
      );

      // Modify the ignore file
      // ignore ファイルを書き換える
      await fs.writeFile(path.join(tmpDir, '.gitignore'), 'b.txt');

      // Second crawl should miss the cache and trigger a recrawl
      // 2 回目のクロールはキャッシュミスとなり、再クロールが走るはず
      const ignore2 = getIgnore();
      const results2 = await crawl(getOptions(ignore2));
      expect(results2).toEqual(
        expect.arrayContaining(['.', '.gitignore', 'a.txt']),
      );
    });

    it('should miss the cache after TTL expires', async () => {
      tmpDir = await createTmpDir({ 'file1.js': '' });
      const service = new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      });
      const ignore = loadIgnoreRules(service, []);
      const options = {
        crawlDirectory: tmpDir,
        cwd: tmpDir,
        ignore,
        cache: true,
        cacheTtl: 10, // 10 seconds （10 秒の有効期限）
      };

      const readSpy = vi.spyOn(cache, 'read');
      const writeSpy = vi.spyOn(cache, 'write');

      await crawl(options);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy).toHaveBeenCalledTimes(1);

      // Advance time past the TTL
      // TTL（10 秒 = 10000 ms）を過ぎるまで時間を進める。期限切れなので 2 回目は再度 write される
      await vi.advanceTimersByTimeAsync(11000);

      await crawl(options);
      expect(readSpy).toHaveBeenCalledTimes(2);
      expect(writeSpy).toHaveBeenCalledTimes(2);
    });

    it('should miss the cache when maxDepth changes', async () => {
      tmpDir = await createTmpDir({ 'file1.js': '' });
      const service = new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      });
      const ignore = loadIgnoreRules(service, []);
      const getOptions = (maxDepth?: number) => ({
        crawlDirectory: tmpDir,
        cwd: tmpDir,
        ignore,
        cache: true,
        cacheTtl: 10000,
        maxDepth,
      });

      const readSpy = vi.spyOn(cache, 'read');
      const writeSpy = vi.spyOn(cache, 'write');

      // 1. First crawl with maxDepth: 1
      // 1. maxDepth: 1 で最初のクロール
      await crawl(getOptions(1));
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy).toHaveBeenCalledTimes(1);

      // 2. Second crawl with maxDepth: 2, should be a cache miss
      // 2. maxDepth: 2 で 2 回目のクロール。キャッシュミスになるはず
      await crawl(getOptions(2));
      expect(readSpy).toHaveBeenCalledTimes(2);
      expect(writeSpy).toHaveBeenCalledTimes(2);

      // 3. Third crawl with maxDepth: 1 again, should be a cache hit.
      // 3. 再び maxDepth: 1 で 3 回目のクロール。キャッシュヒットになるはず
      await crawl(getOptions(1));
      expect(readSpy).toHaveBeenCalledTimes(3);
      expect(writeSpy).toHaveBeenCalledTimes(2); // No new write （新たな書き込みはない）
    });
  });

  // 【補足】maxDepth（fdir の走査深さ上限）の効き方の検証。深さ 0 はルート直下のみで、
  // ディレクトリ自体（'level1/'）は列挙されるがその中身は列挙されない。undefined なら無制限。
  describe('with maxDepth', () => {
    beforeEach(async () => {
      tmpDir = await createTmpDir({
        'file-root.txt': '',
        level1: {
          'file-level1.txt': '',
          level2: {
            'file-level2.txt': '',
            level3: {
              'file-level3.txt': '',
            },
          },
        },
      });
    });

    const getCrawlResults = async (maxDepth?: number) => {
      const service = new FileDiscoveryService(tmpDir, {
        respectGitIgnore: false,
        respectBrandIgnore: false,
      });
      const ignore = loadIgnoreRules(service, []);
      const paths = await crawl({
        crawlDirectory: tmpDir,
        cwd: tmpDir,
        ignore,
        cache: false,
        cacheTtl: 0,
        maxDepth,
      });
      return paths;
    };

    it('should only crawl top-level files when maxDepth is 0', async () => {
      const results = await getCrawlResults(0);
      expect(results).toEqual(
        expect.arrayContaining(['.', 'level1/', 'file-root.txt']),
      );
    });

    it('should crawl one level deep when maxDepth is 1', async () => {
      const results = await getCrawlResults(1);
      expect(results).toEqual(
        expect.arrayContaining([
          '.',
          'level1/',
          'level1/level2/',
          'file-root.txt',
          'level1/file-level1.txt',
        ]),
      );
    });

    it('should crawl two levels deep when maxDepth is 2', async () => {
      const results = await getCrawlResults(2);
      expect(results).toEqual(
        expect.arrayContaining([
          '.',
          'level1/',
          'level1/level2/',
          'level1/level2/level3/',
          'file-root.txt',
          'level1/file-level1.txt',
          'level1/level2/file-level2.txt',
        ]),
      );
    });

    it('should perform a full recursive crawl when maxDepth is undefined', async () => {
      const results = await getCrawlResults(undefined);
      expect(results).toEqual(
        expect.arrayContaining([
          '.',
          'level1/',
          'level1/level2/',
          'level1/level2/level3/',
          'file-root.txt',
          'level1/file-level1.txt',
          'level1/level2/file-level2.txt',
          'level1/level2/level3/file-level3.txt',
        ]),
      );
    });
  });

  // 【補足】maxFiles（返すファイル数の上限）に達したら打ち切ること。巨大リポジトリで
  // 走査が終わらない・メモリを使い切るのを防ぐ仕組み。打ち切り（truncated）時はキャッシュにも保存されない。
  it('should detect truncation when maxFiles is hit', async () => {
    tmpDir = await createTmpDir({
      'file1.js': '',
      'file2.js': '',
      'file3.js': '',
    });

    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: false,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);

    const paths = await crawl({
      crawlDirectory: tmpDir,
      cwd: tmpDir,
      ignore,
      cache: false,
      cacheTtl: 0,
      maxFiles: 2,
    });

    // fdir returns files and directories.
    // In our filter, we only increment fileCount for files.
    // So we should have 2 files + some directories.
    //
    // 日本語
    // fdir はファイルとディレクトリの両方を返す。
    // フィルタ内で fileCount を増やすのはファイルのときだけなので、
    // 結果は「ファイル 2 件 + いくつかのディレクトリ」になるはず。
    const files = paths.filter((p) => p !== '.' && !p.endsWith('/'));
    expect(files.length).toBe(2);
  });
});

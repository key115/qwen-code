/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  afterEach,
  vi,
  beforeEach,
  type MockInstance,
} from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as childProcess from 'node:child_process';
import * as cache from './crawlCache.js';
import type { CrawlOptions } from './crawler.js';
import {
  crawl,
  __setCommandRunnerForTests,
  __resetCrawlerStateForTests,
} from './crawler.js';
import {
  createTmpDir,
  cleanupTmpDir,
} from '../../test-utils/file-system-test-helpers.js';
import type { Ignore } from './ignore.js';
import { loadIgnoreRules } from './ignore.js';

// 【補足】このファイルの役割: crawler.ts の crawl()（ワークスペースのファイル/ディレクトリ一覧を列挙する関数）のテスト。
// crawl() は fileSearch.ts（@ 補完などのファイル検索）から呼ばれ、次の 3 段階で速い方法から試す:
//   1. git ls-files（git リポジトリ内）→ 2. ripgrep（`rg --files`）→ 3. fdir（純 JS のディレクトリ走査）
// テストは主に次の 2 通りで書かれている:
// - 本物: createTmpDir() で一時ディレクトリに実ファイルを作り、必要なら initGitRepo() で本物の git リポジトリにする
// - 偽装: __setCommandRunnerForTests() で git/rg の実行結果を差し替え（fakeGitRepo / fakeRipgrepOnly /
//   failAllCommands）、特定の出力や失敗を再現する
// 検証範囲: ignore ルール、キャッシュ（crawlCache.ts）、maxDepth/maxFiles、フォールバックと警告、
// git 特有のケース（サブモジュール・スパースチェックアウト・削除済みファイル・worktree）、
// 再クロール抑制（throttling）と index の mtime による変更検知。
// 期待値の配列は「'.'（クロールルート自身）＋ 'dir/'（末尾スラッシュのディレクトリ）＋ ファイル」という形式。

// 【補足】子プロセスでコマンドを実行し、終了を Promise で待つテスト用ヘルパー（git init などの準備に使う）。
// childProcess.execFile はコールバック形式の API なので、new Promise で包んで await できるようにしている。
async function runExecFile(
  command: string,
  args: string[],
  cwd: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    childProcess.execFile(
      command,
      args,
      { cwd, windowsHide: true },
      (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      },
    );
  });
}

// 【補足】CI 環境にユーザー名・メール・GPG 署名の設定が無くても commit できるよう、`-c` で一時設定を渡す。
const gitCommit = (dir: string, message: string) =>
  runExecFile(
    'git',
    [
      '-c',
      'user.name=Qwen Test',
      '-c',
      'user.email=qwen-test@example.com',
      'commit',
      '--no-gpg-sign',
      '-m',
      message,
    ],
    dir,
  );

async function initGitRepo(dir: string): Promise<void> {
  await runExecFile('git', ['init'], dir);
  await runExecFile('git', ['add', '.'], dir);
  await gitCommit(dir, 'init');
}

/** loadIgnoreRules for `projectRoot`, every source off unless enabled. （`projectRoot` 用の loadIgnoreRules。明示的に有効化しない限り、すべての除外ソースは無効。） */
const rules = (
  projectRoot: string,
  useGitignore = false,
  useQwenignore = false,
  ignoreDirs: string[] = [],
) => loadIgnoreRules({ projectRoot, useGitignore, useQwenignore, ignoreDirs });

/** crawl() options for `dir` (also the cwd) with caching off. （`dir`（cwd も同じ）を対象とする、キャッシュ無効の crawl() オプション。） */
const opts = (
  dir: string,
  ignore: Ignore,
  extra: Partial<CrawlOptions> = {},
): CrawlOptions => ({
  crawlDirectory: dir,
  cwd: dir,
  ignore,
  cache: false,
  cacheTtl: 0,
  ...extra,
});

const fail = () => ({ success: false, lines: [] as string[] });

/** A command runner under which git and rg both fail (the fdir fallback). （git と rg の両方が失敗するコマンド実行関数。最後の手段 fdir 経路に入らせる。） */
const failAllCommands = () => __setCommandRunnerForTests(async () => fail());

/**
 * A fake git repo at `root`: rev-parse reports it, ls-files --others and
 * --deleted list nothing, and ls-files --cached lists `cached` (null: that
 * command fails). rg lists `rg` when given, and everything else fails.
 * `calls` records the args of every command run.
 *
 * 日本語
 * `root` にある偽の git リポジトリ: rev-parse はそこをリポジトリルートとして返し、
 * ls-files --others と --deleted は何も列挙せず、ls-files --cached は `cached` を列挙する
 * （null ならそのコマンドは失敗する）。rg は `rg` が与えられればそれを列挙し、それ以外はすべて失敗する。
 * `calls` には実行された全コマンドの引数が記録される。
 * 【補足】`cached` の各行は `ls-files -t` の出力形式（先頭にステータス文字。'H ' = 通常の追跡、
 * 'S ' = skip-worktree）を真似る。本物の git では作りにくい状態（サブモジュールの不整合など）を再現するのに使う。
 */
function fakeGitRepo(
  root: string,
  cached: string[] | null,
  { rg, calls }: { rg?: string[]; calls?: string[][] } = {},
) {
  __setCommandRunnerForTests(async (command, args) => {
    calls?.push(args);
    if (command === 'git') {
      if (args.includes('rev-parse') && args.includes('--show-toplevel')) {
        return { success: true, lines: [root] };
      }
      if (args.includes('ls-files') && args.includes('--others')) {
        return { success: true, lines: [] };
      }
      if (args.includes('ls-files') && args.includes('--deleted')) {
        return { success: true, lines: [] };
      }
      if (args.includes('ls-files') && args.includes('--cached')) {
        return cached ? { success: true, lines: [...cached] } : fail();
      }
    }
    if (command === 'rg' && rg) {
      return { success: true, lines: [...rg] };
    }
    return fail();
  });
}

/** git fails; rg answers `respond(args)` and its args are recorded. （git は失敗し、rg は `respond(args)` の結果を返す。rg に渡された引数は記録される。） */
// 【補足】戻り値 rgArgsSeen で、crawler が rg にどんなオプション（例: --no-ignore）を渡したかを検証できる。
function fakeRipgrepOnly(respond: (args: string[]) => string[]) {
  const rgArgsSeen: string[][] = [];
  __setCommandRunnerForTests(async (command, args) => {
    if (command !== 'rg') return fail();
    rgArgsSeen.push(args);
    return { success: true, lines: respond(args) };
  });
  return rgArgsSeen;
}

/** The crawler's "falling back to …" warnings, in order. （クローラーが出した「falling back to …」警告を、出た順に返す。） */
// 【補足】console.warn のスパイ（MockInstance）の呼び出し履歴から、フォールバック警告だけを抜き出す。
// `(m): m is string =>` は型ガード（type guard）で、filter 後の配列の型を string[] に絞り込む TypeScript 構文。
const degradations = (warnSpy: MockInstance) =>
  warnSpy.mock.calls
    .map((c) => c[0])
    .filter(
      (m): m is string =>
        typeof m === 'string' && m.startsWith('[crawler] falling back to'),
    );

describe('crawler', () => {
  let tmpDir: string;
  // 【補足】crawler.ts はモジュール内に状態（コマンド実行関数の差し替え、スロットル時刻、スナップショット）を
  // 持つので、テストごとに本物の実行関数へ戻し、状態を全消去して、テスト間の干渉を防ぐ。
  afterEach(async () => {
    if (tmpDir) {
      await cleanupTmpDir(tmpDir);
    }
    __setCommandRunnerForTests();
    __resetCrawlerStateForTests();
    vi.restoreAllMocks();
  });

  /** Crawls tmpDir with caching off. （キャッシュ無効で tmpDir をクロールする。） */
  const crawlTmp = (ignore: Ignore, extra?: Partial<CrawlOptions>) =>
    crawl(opts(tmpDir, ignore, extra));

  // 【補足】以下の ignore 系テストは fileSearch.test.ts と同じシナリオを crawl() 単体で確認する。
  // 結果の順序はクロール方式（git/rg/fdir）で変わり得るので、arrayContaining で「含まれること」だけを見る。
  it('should use .qwenignore rules', async () => {
    tmpDir = await createTmpDir({
      '.qwenignore': 'dist/',
      dist: ['ignored.js'],
      src: ['not-ignored.js'],
    });

    const results = await crawlTmp(rules(tmpDir, false, true));

    expect(results).toEqual(
      expect.arrayContaining([
        '.',
        'src/',
        '.qwenignore',
        'src/not-ignored.js',
      ]),
    );
  });

  it('should combine .gitignore and .qwenignore rules', async () => {
    tmpDir = await createTmpDir({
      '.gitignore': 'dist/',
      '.qwenignore': 'build/',
      dist: ['ignored-by-git.js'],
      build: ['ignored-by-gemini.js'],
      src: ['not-ignored.js'],
    });

    const results = await crawlTmp(rules(tmpDir, true, true));

    expect(results).toEqual(
      expect.arrayContaining([
        '.',
        'src/',
        '.qwenignore',
        '.gitignore',
        'src/not-ignored.js',
      ]),
    );
  });

  it('should use ignoreDirs option', async () => {
    tmpDir = await createTmpDir({
      logs: ['some.log'],
      src: ['main.js'],
    });

    const results = await crawlTmp(rules(tmpDir, false, false, ['logs']));

    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', 'src/main.js']),
    );
  });

  it('should handle negated directories', async () => {
    tmpDir = await createTmpDir({
      '.gitignore': ['build/**', '!build/public', '!build/public/**'].join(
        '\n',
      ),
      build: {
        'private.js': '',
        public: ['index.html'],
      },
      src: ['main.js'],
    });

    const results = await crawlTmp(rules(tmpDir, true));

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

  it('should handle root-level file negation', async () => {
    tmpDir = await createTmpDir({
      '.gitignore': ['*.mk', '!Foo.mk'].join('\n'),
      'bar.mk': '',
      'Foo.mk': '',
    });

    const results = await crawlTmp(rules(tmpDir, true));

    expect(results).toEqual(
      expect.arrayContaining(['.', '.gitignore', 'Foo.mk']),
    );
    // bar.mk matches *.mk and is not negated, so it should be filtered out
    // bar.mk は *.mk にマッチし、否定もされていないので除外されるはず
    expect(results).not.toContain('bar.mk');
  });

  it('should handle directory negation with glob', async () => {
    tmpDir = await createTmpDir({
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

    const results = await crawlTmp(rules(tmpDir, true));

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
      '.gitignore': ['dist/**', '!dist/keep.js'].join('\n'),
      dist: ['ignore.js', 'keep.js'],
      src: ['main.js'],
    });

    const results = await crawlTmp(rules(tmpDir, true));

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

  it('should initialize correctly when ignore files are missing', async () => {
    tmpDir = await createTmpDir({
      src: ['file1.js'],
    });

    const results = await crawlTmp(rules(tmpDir, true, true));
    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', 'src/file1.js']),
    );
  });

  it('should handle empty or commented-only ignore files', async () => {
    tmpDir = await createTmpDir({
      '.gitignore': '# This is a comment\n\n   \n',
      src: ['main.js'],
    });

    const results = await crawlTmp(rules(tmpDir, true));

    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', '.gitignore', 'src/main.js']),
    );
  });

  it('should always ignore the .git directory', async () => {
    tmpDir = await createTmpDir({
      '.git': ['config', 'HEAD'],
      src: ['main.js'],
    });

    const results = await crawlTmp(rules(tmpDir));

    expect(results).toEqual(
      expect.arrayContaining(['.', 'src/', 'src/main.js']),
    );
  });

  // 【補足】options.cache=true のとき crawl() は crawlCache.ts の TTL 付きキャッシュを使う。
  // cacheTtl は秒単位（crawler.ts 内で ×1000 してミリ秒にしている）。フェイクタイマーで TTL 切れを再現する。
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
      const options = opts(tmpDir, rules(tmpDir), {
        cache: true,
        cacheTtl: 10,
      });

      const crawlSpy = vi.spyOn(cache, 'read');

      await crawl(options);
      expect(crawlSpy).toHaveBeenCalledTimes(1);

      await crawl(options);
      expect(crawlSpy).toHaveBeenCalledTimes(2);
      // fdir should not have been called a second time. We can't spy on it
      // directly, but we can check the cache was hit.
      //
      // 日本語
      // 2 回目は fdir が呼ばれていないはず。fdir を直接スパイすることはできないが、
      // キャッシュにヒットしたことは確認できる。
      // 【補足】crawler.ts と同じ手順（絶対パス化 + POSIX 区切り化したディレクトリ + ignore の指紋）で
      // キャッシュキーを組み立て、そのキーでエントリが存在することを確かめている。
      const canonicalDir = path
        .resolve(options.crawlDirectory)
        .split(path.sep)
        .join('/');
      const cacheKey = cache.getCacheKey(
        canonicalDir,
        options.ignore.getFingerprint(),
        undefined,
      );
      expect(cache.read(cacheKey)).toBeDefined();
    });

    it('should miss the cache when ignore rules change', async () => {
      tmpDir = await createTmpDir({
        '.gitignore': 'a.txt',
        'a.txt': '',
        'b.txt': '',
      });
      const crawlCached = () =>
        crawl(
          opts(tmpDir, rules(tmpDir, true), { cache: true, cacheTtl: 10000 }),
        );

      // Initial crawl to populate the cache
      // 最初のクロールでキャッシュを埋める
      const results1 = await crawlCached();
      expect(results1).toEqual(
        expect.arrayContaining(['.', '.gitignore', 'b.txt']),
      );

      // Modify the ignore file
      // ignore ファイルを書き換える
      await fs.writeFile(path.join(tmpDir, '.gitignore'), 'b.txt');

      // Second crawl should miss the cache and trigger a recrawl
      // 2 回目のクロールはキャッシュミスになり、再クロールが走るはず
      // 【補足】crawlCached() は呼ぶたびに rules() で .gitignore を読み直すので、ignore の指紋が変わり、
      // キャッシュキーも変わる（＝古い結果は使われない）。
      const results2 = await crawlCached();
      expect(results2).toEqual(
        expect.arrayContaining(['.', '.gitignore', 'a.txt']),
      );
    });

    it('should miss the cache after TTL expires', async () => {
      tmpDir = await createTmpDir({ 'file1.js': '' });
      const options = opts(tmpDir, rules(tmpDir), {
        cache: true,
        cacheTtl: 10, // 10 seconds （10 秒。秒単位で指定する）
      });

      const readSpy = vi.spyOn(cache, 'read');
      const writeSpy = vi.spyOn(cache, 'write');

      await crawl(options);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy).toHaveBeenCalledTimes(1);

      // Advance time past the TTL
      // TTL を過ぎるまで時間を進める（11000ms > 10 秒）
      await vi.advanceTimersByTimeAsync(11000);

      await crawl(options);
      expect(readSpy).toHaveBeenCalledTimes(2);
      expect(writeSpy).toHaveBeenCalledTimes(2);
    });

    it('should miss the cache when maxDepth changes', async () => {
      tmpDir = await createTmpDir({ 'file1.js': '' });
      const ignore = rules(tmpDir);
      const getOptions = (maxDepth?: number) =>
        opts(tmpDir, ignore, { cache: true, cacheTtl: 10000, maxDepth });

      const readSpy = vi.spyOn(cache, 'read');
      const writeSpy = vi.spyOn(cache, 'write');

      // 【補足】maxDepth はキャッシュキーに含まれるので、深さが違えば別エントリになる。
      // read は毎回呼ばれ、write はキャッシュミスのときだけ呼ばれることで、ヒット/ミスを判別している。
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
      expect(writeSpy).toHaveBeenCalledTimes(2); // No new write （新たな書き込みは無い）
    });

    // 【補足】git 経路・rg 経路のどちらで列挙した結果も、キャッシュに書かれ再利用されることを確認する
    // （write が 1 回だけ = 2 回目はキャッシュから返った）。
    it('should hit cache when crawling a git repo twice', async () => {
      tmpDir = await createTmpDir({ 'tracked.js': '' });
      await initGitRepo(tmpDir);

      cache.clear();
      const options = opts(tmpDir, rules(tmpDir), {
        cache: true,
        cacheTtl: 3600,
      });

      const writeSpy = vi.spyOn(cache, 'write');

      const first = await crawl(options);
      expect(first.length).toBeGreaterThan(0);
      expect(first).toContain('tracked.js');

      const second = await crawl(options);
      expect(second).toEqual(first);
      expect(writeSpy).toHaveBeenCalledTimes(1);
    });

    it('should hit cache for ripgrep path when not a git repo', async () => {
      tmpDir = await createTmpDir({ 'only.js': '' });

      cache.clear();
      const options = opts(tmpDir, rules(tmpDir), {
        cache: true,
        cacheTtl: 3600,
      });

      const writeSpy = vi.spyOn(cache, 'write');

      const first = await crawl(options);
      expect(first).toContain('only.js');

      await crawl(options);

      expect(writeSpy).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】maxDepth はクロールの深さ制限。0 ならルート直下のファイルと、直下のディレクトリ名
  // （'level1/'）だけを返す。ディレクトリ行は「そのディレクトリの中身」の 1 段手前まで出る点に注意
  // （例: maxDepth=1 で 'level1/level2/' は出るが、その中のファイルは出ない）。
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

    const getCrawlResults = (maxDepth?: number) =>
      crawlTmp(rules(tmpDir), { maxDepth });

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

    // 【補足】crawlDirectory（走査開始点）が cwd のサブディレクトリでも、深さは crawlDirectory 起点で数える。
    // 一方、結果のパスは cwd（tmpDir）相対なので 'level1/...' の形になる。
    // fs.realpath は macOS の /var → /private/var のようなシンボリックリンクを解決し、git の出力と揃えるため。
    it('should treat maxDepth as relative to the crawl directory', async () => {
      await initGitRepo(tmpDir);
      tmpDir = await fs.realpath(tmpDir);

      const results = await crawlTmp(rules(tmpDir), {
        crawlDirectory: path.join(tmpDir, 'level1'),
        maxDepth: 0,
      });

      expect(results).toEqual(
        expect.arrayContaining([
          '.',
          'level1/',
          'level1/file-level1.txt',
          'level1/level2/',
        ]),
      );
      expect(results).not.toContain('level1/level2/file-level2.txt');
      expect(results).not.toContain('level1/level2/level3/');
    });
  });

  // 【補足】maxFiles は巨大リポジトリでメモリ・時間を食い過ぎないための件数上限（予算: budget）。
  describe('with maxFiles', () => {
    it('should truncate results when maxFiles is exceeded', async () => {
      tmpDir = await createTmpDir({
        'a.txt': '',
        'b.txt': '',
        'c.txt': '',
        sub: ['d.txt', 'e.txt'],
      });

      const ignore = rules(tmpDir);
      const allResults = await crawlTmp(ignore);
      const limitedResults = await crawlTmp(ignore, { maxFiles: 3 });

      expect(allResults.length).toBeGreaterThan(3);
      expect(limitedResults.length).toBe(3);
    });

    it('should not count file-ignored entries toward maxFiles budget', async () => {
      tmpDir = await createTmpDir({
        '.gitignore': '*.log',
        'a.txt': '',
        'b.txt': '',
        'noise1.log': '',
        'noise2.log': '',
        'noise3.log': '',
      });

      // Valid entries: '.', '.gitignore', 'a.txt', 'b.txt' = 4
      // Ignored entries: 'noise1.log', 'noise2.log', 'noise3.log'
      // With maxFiles=4, all valid entries should fit because
      // .log files are filtered out before the cap is applied.
      //
      // 日本語
      // 有効なエントリ: '.', '.gitignore', 'a.txt', 'b.txt' = 4 件
      // 除外されるエントリ: 'noise1.log', 'noise2.log', 'noise3.log'
      // .log ファイルは上限を適用する前に除外されるので、maxFiles=4 でも有効なエントリはすべて収まるはず。
      // 【補足】除外対象を予算に数えてしまうと、ノイズの多いリポジトリで本当に必要なファイルが
      // 上限に押し出されて検索に出なくなる。
      const results = await crawlTmp(rules(tmpDir, true), { maxFiles: 4 });

      expect(results).toEqual(
        expect.arrayContaining(['.', '.gitignore', 'a.txt', 'b.txt']),
      );
      for (const r of results) {
        expect(r).not.toMatch(/\.log$/);
      }
    });

    it('should not truncate when maxFiles exceeds total entries', async () => {
      tmpDir = await createTmpDir({
        'a.txt': '',
        'b.txt': '',
      });

      const results = await crawlTmp(rules(tmpDir), { maxFiles: 1000 });

      expect(results.length).toBeLessThanOrEqual(1000);
      expect(results).toEqual(expect.arrayContaining(['.', 'a.txt', 'b.txt']));
    });
  });

  // 【補足】クロール方式の選択とフォールバックのテスト群（名前は two-tier だが、実際には最後に fdir もある）。
  describe('two-tier strategy: git ls-files + ripgrep fallback', () => {
    it('should use git ls-files in a git repo', async () => {
      tmpDir = await createTmpDir({
        'file1.js': '',
        src: ['file2.js'],
      });
      await initGitRepo(tmpDir);

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toEqual(
        expect.arrayContaining(['.', 'src/', 'file1.js', 'src/file2.js']),
      );
    });

    // 【補足】git は既定（core.quotePath=true）で非 ASCII のパスを "\303\251" のような 8 進エスケープ付きで
    // 出力する。crawler.ts は `-c core.quotePath=false` を付けて git を実行しているので、
    // 元のファイル名（café.txt, 文档.md）のまま返ることを確認する。
    it('should preserve non-ASCII tracked paths from git output', async () => {
      tmpDir = await createTmpDir({
        'café.txt': '',
        '文档.md': '',
        plain: ['nested.txt'],
      });
      await initGitRepo(tmpDir);

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toEqual(
        expect.arrayContaining(['café.txt', '文档.md', 'plain/nested.txt']),
      );
    });

    // 【補足】本物の git サブモジュールを作り、`ls-files --recurse-submodules` によって
    // サブモジュール内のファイル（vendor/lib/inner.txt）も列挙されることを確認する。
    // protocol.file.allow=always は、ローカルパスからのサブモジュール追加を許可する（新しい git では既定で禁止）。
    // git 操作が多く遅いので、タイムアウトを 15 秒に延ばしている。
    it('should recurse into tracked submodules on the git path', async () => {
      tmpDir = await createTmpDir({});
      const parentRepo = path.join(tmpDir, 'parent');
      const submoduleSource = path.join(tmpDir, 'submodule-source');

      await fs.mkdir(parentRepo);
      await fs.mkdir(submoduleSource);
      await fs.writeFile(path.join(submoduleSource, 'inner.txt'), 'submodule');
      await initGitRepo(submoduleSource);

      await fs.writeFile(path.join(parentRepo, 'root.txt'), 'root');
      await initGitRepo(parentRepo);
      await runExecFile(
        'git',
        [
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          submoduleSource,
          'vendor/lib',
        ],
        parentRepo,
      );
      await gitCommit(parentRepo, 'add submodule');

      const results = await crawl(opts(parentRepo, rules(parentRepo)));

      expect(results).toContain('vendor/lib/inner.txt');
    }, 15_000);

    // 【補足】index には載っているが実際のファイルが無いパス（deleted.txt）は結果から除く。
    // 偽の git では `--deleted` が何も返さないので、crawler.ts の lstat による実在確認で除外されることを検証している
    // 【推測】サブモジュール内の削除は親の `ls-files --deleted` に出ないケースを想定。
    it('should skip missing tracked paths from submodule indexes', async () => {
      tmpDir = await createTmpDir({});
      await fs.mkdir(path.join(tmpDir, 'vendor', 'lib'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'vendor', 'lib', 'alive.txt'), '');
      fakeGitRepo(tmpDir, [
        'H vendor/lib/alive.txt',
        'H vendor/lib/deleted.txt',
      ]);

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toContain('vendor/lib/alive.txt');
      expect(results).not.toContain('vendor/lib/deleted.txt');
    });

    // 【補足】gitlink = サブモジュールを指す index エントリ。未初期化のサブモジュールでは、ls-files が
    // 'vendor/lib' というディレクトリ自体を「ファイル」として出してしまうので、それを結果に含めないことを確認する。
    it('should skip cached gitlink directories from uninitialized submodules', async () => {
      tmpDir = await createTmpDir({});
      await fs.mkdir(path.join(tmpDir, 'vendor', 'lib'), { recursive: true });
      fakeGitRepo(tmpDir, ['H vendor/lib']);

      const results = await crawlTmp(rules(tmpDir));

      expect(results).not.toContain('vendor/lib');
      expect(results).not.toContain('vendor/lib/');
    });

    // 【補足】サブディレクトリから crawl しても `git rev-parse --show-toplevel` で git ルートを求め、
    // git ルート相対の出力を cwd 相対（'src/file2.js'）に正しく変換できることを確認する。
    it('should resolve the git root from a subdirectory crawl', async () => {
      tmpDir = await createTmpDir({
        src: ['file2.js'],
      });
      await initGitRepo(tmpDir);
      tmpDir = await fs.realpath(tmpDir);

      const results = await crawlTmp(rules(tmpDir), {
        crawlDirectory: path.join(tmpDir, 'src'),
      });

      expect(results).toContain('src/file2.js');
      expect(results).toContain('src/');
    });

    // 【補足】commit 済みだが作業ツリーから消したファイルは、`ls-files --deleted` で検出して除外する
    // （存在しないファイルを @ 補完の候補に出さないため）。
    it('should not include tracked files deleted from the working tree', async () => {
      tmpDir = await createTmpDir({
        'alive.txt': '',
        'deleted.txt': '',
      });
      await initGitRepo(tmpDir);
      await fs.unlink(path.join(tmpDir, 'deleted.txt'));

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toContain('alive.txt');
      expect(results).not.toContain('deleted.txt');
    });

    // 【補足】スパースチェックアウト（sparse-checkout）で作業ツリーに展開されていないファイルは、
    // `ls-files -t` でステータス 'S'（skip-worktree）になるので除外する。
    it('should ignore sparse-checkout skip-worktree tracked entries', async () => {
      tmpDir = await createTmpDir({ 'keep.txt': '', 'skip.txt': '' });
      fakeGitRepo(tmpDir, ['S skip.txt', 'H keep.txt']);

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toContain('keep.txt');
      expect(results).not.toContain('skip.txt');
    });

    // 【補足】'H ' の後ろをそのままパスとして扱い、trim() などで先頭・末尾の空白を削らないことを確認する
    // （'H  leading.txt' はステータス 'H' + 区切りの空白 + ' leading.txt'）。
    it('should preserve leading and trailing spaces in tracked filenames', async () => {
      tmpDir = await createTmpDir({
        ' leading.txt': '',
        'trailing.txt ': '',
      });
      fakeGitRepo(tmpDir, ['H  leading.txt', 'H trailing.txt ']);

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toContain(' leading.txt');
      expect(results).toContain('trailing.txt ');
    });

    // 【補足】git 管理外では git 失敗は想定内なので警告を出さず、rg が使えないときだけ
    // fdir へのフォールバック警告を 1 回出す。console.warn はモックして出力を抑えつつ内容を検証する。
    it('should fall back to fdir when not in a git repo and ripgrep unavailable', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      failAllCommands();
      tmpDir = await createTmpDir({
        'index.js': '',
        lib: ['util.js'],
      });

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toEqual(
        expect.arrayContaining(['.', 'lib/', 'index.js', 'lib/util.js']),
      );
      expect(degradations(warnSpy)).toEqual([
        '[crawler] falling back to fdir (ripgrep unavailable)',
      ]);
      warnSpy.mockRestore();
    });

    // 【補足】git ls-files はフラットに全ファイルを返すので、深さ制限は crawler.ts 側で後から適用する。
    // その経路でも maxDepth が守られることを確認する。
    it('should respect maxDepth on git ls-files path', async () => {
      tmpDir = await createTmpDir({
        root: ['top.js'],
        nested: {
          deep: ['file.js'],
        },
      });
      await initGitRepo(tmpDir);

      const results = await crawlTmp(rules(tmpDir), { maxDepth: 0 });

      expect(results).toEqual(
        expect.arrayContaining(['.', 'root/', 'nested/']),
      );
      expect(results).not.toContain('root/top.js');
      expect(results).not.toContain('nested/deep/');
      expect(results).not.toContain('nested/deep/file.js');
    });

    // 【補足】未追跡ファイルの列挙（`ls-files --others`）では、useGitignore=true なら --exclude-standard で
    // .gitignore 対象を最初から列挙しない（巨大な node_modules 等を読み込まないため）。
    // useGitignore=false なら gitignore 対象も含めて列挙される。
    it('should avoid enumerating gitignored untracked files on git path', async () => {
      tmpDir = await createTmpDir({
        '.gitignore': '*.log',
        'keep.log': '',
        'keep.txt': '',
      });
      await initGitRepo(tmpDir);

      const withoutGitignoreResults = await crawlTmp(rules(tmpDir), {
        useGitignore: false,
      });
      expect(withoutGitignoreResults).toContain('keep.log');
      expect(withoutGitignoreResults).toContain('keep.txt');

      const withGitignoreResults = await crawlTmp(rules(tmpDir, true), {
        useGitignore: true,
      });
      expect(withGitignoreResults).not.toContain('keep.log');
      expect(withGitignoreResults).toContain('keep.txt');
    });

    // 【補足】回帰テスト: ディレクトリ行（'nested/'）を予算に数えてしまうと、maxFiles=1 で
    // 唯一のファイル nested/deep.txt が押し出されてしまう。予算はファイルだけに数えることを確認する。
    it('should not drop files after directory expansion when maxFiles is small', async () => {
      tmpDir = await createTmpDir({
        nested: ['deep.txt'],
      });
      await initGitRepo(tmpDir);

      const results = await crawlTmp(rules(tmpDir), {
        useGitignore: false,
        maxFiles: 1,
      });

      expect(results).toContain('nested/deep.txt');
    });

    // 【補足】rg は既定で .gitignore を尊重するので、useGitignore=false のときは --no-ignore を付けて
    // gitignore 対象も列挙させる必要がある。偽の rg は --no-ignore の有無で返す内容を変えている。
    it('should include gitignored files in non-git rg fallback when useGitignore is false', async () => {
      const rgArgsSeen = fakeRipgrepOnly((args) =>
        args.includes('--no-ignore') ? ['keep.log', 'keep.txt'] : ['keep.txt'],
      );
      tmpDir = await createTmpDir({
        '.gitignore': '*.log',
        'keep.log': '',
        'keep.txt': '',
      });

      const results = await crawlTmp(rules(tmpDir), { useGitignore: false });

      expect(results).toContain('keep.log');
      expect(results).toContain('keep.txt');
      expect(rgArgsSeen).toHaveLength(1);
      expect(rgArgsSeen[0]).toContain('--no-ignore');
    });

    // 【補足】逆に useGitignore=true（既定）なら --no-ignore を付けず、rg 自身に .gitignore を適用させる。
    it('should omit --no-ignore on ripgrep when useGitignore is true (default)', async () => {
      const rgArgsSeen = fakeRipgrepOnly(() => ['keep.txt']);
      tmpDir = await createTmpDir({
        '.gitignore': '*.log',
        'keep.log': '',
        'keep.txt': '',
      });

      await crawlTmp(rules(tmpDir, true), { useGitignore: true });

      expect(rgArgsSeen).toHaveLength(1);
      expect(rgArgsSeen[0]).not.toContain('--no-ignore');
    });

    // 【補足】cache=false 経路の最適化の検証。1 回目は --cached（追跡ファイル一覧、巨大になり得る）と
    // --others/--deleted（作業ツリーの変化）を実行する。2 回目はスロットル期間内で作業ツリーの指紋も
    // 変わっていないので、重い --cached を再実行せず前回のスナップショットを使うはず。
    it('should not run git ls-files --cached on second crawl when throttled and working tree unchanged', async () => {
      tmpDir = await createTmpDir({ 'tracked.js': '' });
      const gitCalls: string[][] = [];
      fakeGitRepo(tmpDir, ['tracked.js'], { calls: gitCalls });
      const options = opts(tmpDir, rules(tmpDir));

      await crawl(options);
      const callsAfterFirst = gitCalls.length;
      expect(gitCalls.filter((a) => a.includes('--cached'))).toHaveLength(1);
      expect(
        gitCalls.some(
          (a) =>
            a.includes('-z') &&
            a.includes('ls-files') &&
            (a.includes('--others') || a.includes('--deleted')),
        ),
      ).toBe(true);

      await crawl(options);

      const newCalls = gitCalls.slice(callsAfterFirst);
      expect(newCalls.some((a) => a.includes('--cached'))).toBe(false);
    });

    // 【補足】git リポジトリ内なのに git の列挙が失敗した場合は異常なので、ripgrep へのフォールバック警告を出す。
    it('should fall back to ripgrep when git ls-files --cached fails inside a git repo', async () => {
      tmpDir = await createTmpDir({ 'via-rg.js': '' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fakeGitRepo(tmpDir, null, { rg: ['via-rg.js'] });

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toContain('via-rg.js');
      expect(degradations(warnSpy)).toContain(
        '[crawler] falling back to ripgrep (git ls-files unavailable)',
      );
      warnSpy.mockRestore();
    });

    // 【補足】git → rg → fdir と 2 段階劣化した場合、警告がその順で 2 つ出ることを確認する。
    it('should warn on git→rg→fdir degradation when git listing then rg fail', async () => {
      tmpDir = await createTmpDir({ 'only-fdir.js': '' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fakeGitRepo(tmpDir, null);

      const results = await crawlTmp(rules(tmpDir));

      expect(results).toContain('only-fdir.js');
      expect(degradations(warnSpy)).toEqual([
        '[crawler] falling back to ripgrep (git ls-files unavailable)',
        '[crawler] falling back to fdir (ripgrep unavailable)',
      ]);
      warnSpy.mockRestore();
    });

    /**
     * Makes the *real* `runCommand` hit a genuine `spawn` ENOENT partway
     * through a crawl, without stubbing `__setCommandRunnerForTests`.
     *
     * `crawlWithGitLsFiles` reads `options.ignore.getDirectoryFilter()` after
     * `rev-parse` and the `ls-files --others` / `--deleted` probes have already
     * spawned successfully, but before it spawns `ls-files --cached` and before
     * the ripgrep probe. Clearing `PATH` at that point makes those two spawns
     * really fail with ENOENT — reproducing #14537's "`rg` is not installed"
     * condition on any machine, including CI runners that do ship `rg`.
     *
     * Returns a restore function; callers must run it in a `finally`.
     *
     * 日本語
     * `__setCommandRunnerForTests` でスタブ化せずに、*本物の* `runCommand` がクロール途中で
     * 実際の `spawn` ENOENT（コマンドが見つからない）に遭遇するようにする。
     *
     * `crawlWithGitLsFiles` は、`rev-parse` と `ls-files --others` / `--deleted` の事前確認が
     * 起動に成功した後、かつ `ls-files --cached` と ripgrep の事前確認を起動する前に、
     * `options.ignore.getDirectoryFilter()` を読む。そのタイミングで `PATH` を空にすると、
     * その 2 つの起動が本当に ENOENT で失敗する — これにより、`rg` を同梱している CI ランナーも含め、
     * どのマシンでも #14537 の「`rg` がインストールされていない」状況を再現できる。
     *
     * 元に戻す関数を返す。呼び出し側は必ず `finally` の中でそれを実行すること。
     * 【補足】getDirectoryFilter をスパイして「呼ばれた瞬間」を PATH を消すフックとして利用している。
     * PATH を戻し忘れると後続テストの git/rg がすべて失敗するため、finally での復元が必須。
     */
    const breakSpawnMidCrawl = (ignore: Ignore): (() => void) => {
      const savedPath = process.env['PATH'];
      const realDirectoryFilter = ignore.getDirectoryFilter.bind(ignore);
      let pathDropped = false;
      const filterSpy = vi
        .spyOn(ignore, 'getDirectoryFilter')
        .mockImplementation(() => {
          if (!pathDropped) {
            pathDropped = true;
            process.env['PATH'] = '';
          }
          return realDirectoryFilter();
        });
      return () => {
        process.env['PATH'] = savedPath;
        filterSpy.mockRestore();
      };
    };

    /**
     * `[crawler] command …` diagnostics matching `needle`, in order.
     *
     * Matched against *all* console.warn output on purpose: the `degradations()`
     * helper filters to `[crawler] falling back to …`, which discards exactly the
     * diagnostic lines under test here.
     *
     * 日本語
     * `needle` にマッチする `[crawler] command …` 診断メッセージを、出た順に返す。
     *
     * 意図的に console.warn の *全* 出力に対してマッチさせている: `degradations()` ヘルパーは
     * `[crawler] falling back to …` だけに絞り込むので、ここで検証したい診断行がまさに捨てられてしまうため。
     */
    const commandDiagnostics = (warns: string[], needle: RegExp) =>
      warns.filter((w) => w.startsWith('[crawler] command') && needle.test(w));

    /**
     * Crawls a real git repo whose `git`/`rg` spawns genuinely fail mid-crawl,
     * returning every `console.warn` line the crawl produced.
     *
     * 日本語
     * `git`/`rg` の起動がクロール途中で本当に失敗する本物の git リポジトリをクロールし、
     * そのクロールで出たすべての `console.warn` 行を返す。
     */
    const crawlWithGenuineSpawnFailure = async (ignore: Ignore) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const restoreSpawn = breakSpawnMidCrawl(ignore);
      try {
        const results = await crawlTmp(ignore);
        return {
          results,
          warns: warnSpy.mock.calls.map((c) => String(c[0])),
        };
      } finally {
        restoreSpawn();
        warnSpy.mockRestore();
      }
    };

    // 【補足】以下 4 つは issue #14537（rg 未インストール環境で生の診断ログが大量／重複して出る問題）の回帰テスト。
    // rg の存在確認は「失敗しても構わない」呼び出し（silentOnFailure）なので、その失敗の生ログは出さず、
    // 「falling back to fdir」の 1 行だけで状況を伝えることを確認する。
    it('should not emit raw spawn diagnostics when the ripgrep probe fails (#14537)', async () => {
      tmpDir = await createTmpDir({ 'tracked.js': '' });
      await initGitRepo(tmpDir);
      const ignore = rules(tmpDir);

      const { results, warns } = await crawlWithGenuineSpawnFailure(ignore);

      // Silencing the probe loses no information: the crawl still succeeds via
      // fdir and the degradation itself is still narrated.
      //
      // 日本語
      // 事前確認を黙らせても情報は失われない: クロールは fdir 経由で成功し、
      // 劣化（degradation）が起きたこと自体は引き続き警告で伝えられる。
      expect(results).toContain('tracked.js');
      expect(warns).toContain(
        '[crawler] falling back to fdir (ripgrep unavailable)',
      );
      expect(commandDiagnostics(warns, /: rg(\s|$)/)).toEqual([]);
    });

    it('should report a single failed spawn once, not twice (#14537)', async () => {
      tmpDir = await createTmpDir({ 'tracked.js': '' });
      await initGitRepo(tmpDir);
      const ignore = rules(tmpDir);

      const { results, warns } = await crawlWithGenuineSpawnFailure(ignore);

      expect(results).toContain('tracked.js');
      expect(warns).toContain(
        '[crawler] falling back to ripgrep (git ls-files unavailable)',
      );
      // `ls-files --cached` is deliberately *not* silent, so this one failed
      // spawn stays observable: it must be reported exactly once. Before the
      // fix the `error` handler logs `command spawn failed` and the `close`
      // handler re-reports the same failure as `command failed … exit=-2`
      // (libuv surfacing UV_ENOENT as the close code).
      //
      // 日本語
      // `ls-files --cached` は意図的に「黙らせない」ので、この 1 件の起動失敗は観測可能なまま残る:
      // ただし報告はちょうど 1 回でなければならない。修正前は、`error` ハンドラが
      // `command spawn failed` を記録し、さらに `close` ハンドラが同じ失敗を
      // `command failed … exit=-2` として再度報告していた（libuv が UV_ENOENT を close のコードとして返すため）。
      // 【補足】Node.js の子プロセスは起動失敗時に 'error' と 'close' の両イベントが発火し得るので、
      // 片方で処理済み（settled）なら他方では報告しないようにしている。
      const diagnostics = commandDiagnostics(warns, /ls-files/);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toContain('command spawn failed');
    });

    it('should suppress the close-handler diagnostic for a silent probe that exits non-zero (#14537)', async () => {
      tmpDir = await createTmpDir({ 'plain.js': '' });
      // Precondition guard, so the assertion below cannot pass vacuously:
      // tmpDir really is outside any git repo, so `findGitRoot` really spawns
      // git and really gets a non-zero *exit* — a different failure shape from
      // the spawn ENOENT above, and the one where `silentOnFailure` (not
      // `settled`) is the deciding leg of the close-handler guard.
      //
      // 日本語
      // 前提条件のガード。下のアサーションが「何も検証せずに」通ってしまわないようにする:
      // tmpDir は本当にどの git リポジトリの外にもあるので、`findGitRoot` は本当に git を起動し、
      // 本当に 0 以外の *終了コード* を受け取る — これは上の spawn ENOENT とは別の失敗の形であり、
      // close ハンドラのガード条件のうち（`settled` ではなく）`silentOnFailure` が決め手になるケースである。
      await expect(
        runExecFile('git', ['rev-parse', '--show-toplevel'], tmpDir),
      ).rejects.toThrow();

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let results: string[] = [];
      let warns: string[] = [];
      try {
        results = await crawlTmp(rules(tmpDir));
        warns = warnSpy.mock.calls.map((c) => String(c[0]));
      } finally {
        warnSpy.mockRestore();
      }

      expect(results).toContain('plain.js');
      expect(commandDiagnostics(warns, /: git(\s|$)/)).toEqual([]);
    });

    it('should stay quiet when the non-silent git listing succeeds (#14537)', async () => {
      tmpDir = await createTmpDir({ 'tracked.js': '' });
      await initGitRepo(tmpDir);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let results: string[] = [];
      let warns: string[] = [];
      try {
        results = await crawlTmp(rules(tmpDir));
        warns = warnSpy.mock.calls.map((c) => String(c[0]));
      } finally {
        warnSpy.mockRestore();
      }

      expect(results).toContain('tracked.js');
      // Precondition guard: nothing fell back, so the git path really succeeded
      // and the *non-silent* `ls-files --cached` really exited 0 — the case
      // where `!ok` is the deciding leg of the close-handler guard.
      //
      // 日本語
      // 前提条件のガード: フォールバックが一切起きていないので、git 経路は本当に成功し、
      // *黙らせていない* `ls-files --cached` も本当に終了コード 0 で終わった — close ハンドラの
      // ガード条件のうち `!ok`（失敗したか）が決め手になるケースである。
      // 【補足】成功時には診断ログが 1 行も出ない（正常系でログを汚さない）ことを最後に確認する。
      expect(
        warns.filter((w) => w.startsWith('[crawler] falling back to')),
      ).toEqual([]);
      expect(commandDiagnostics(warns, /.*/)).toEqual([]);
    });
  });

  // 【補足】cache=false 経路の再クロール抑制（スロットル、既定 5 秒）のテスト。
  // 短時間に何度も crawl() されても毎回 git/rg/fdir を走らせず、前回のスナップショットを再利用する。
  // ただし git 経路では未追跡ファイルの変化だけは毎回確認して反映する。
  describe('throttling', () => {
    beforeEach(() => {
      cache.clear();
    });

    it('should not re-crawl within throttle window', async () => {
      tmpDir = await createTmpDir({ 'file1.js': '' });
      const options = opts(tmpDir, rules(tmpDir));

      const results1 = await crawl(options);
      expect(results1).toContain('file1.js');

      const results2 = await crawl(options);
      expect(results2).toContain('file1.js');
    });

    // 【補足】スロットル期間内でも、`ls-files --others` の指紋が変われば（新規ファイル作成）結果を更新する。
    // ユーザーが作ったばかりのファイルが @ 補完に出ないと困るため。
    it('should refresh untracked files before reusing throttled git results', async () => {
      tmpDir = await createTmpDir({
        'tracked.js': '',
      });
      await initGitRepo(tmpDir);
      const options = opts(tmpDir, rules(tmpDir));

      const first = await crawl(options);
      expect(first).toContain('tracked.js');
      expect(first).not.toContain('new-untracked.js');

      await fs.writeFile(path.join(tmpDir, 'new-untracked.js'), '');

      const second = await crawl(options);
      expect(second).toContain('tracked.js');
      expect(second).toContain('new-untracked.js');
    });

    // 【補足】git 以外（fdir）の経路には安価な変更検知手段が無いので、スロットル期間（5 秒）中は
    // 新しいファイルが見えず、フェイクタイマーで 6 秒進めた後に再クロールされて見えるようになる。
    it('should throttle re-crawl on non-git fallback paths until the window expires', async () => {
      failAllCommands();
      tmpDir = await createTmpDir({ 'file1.js': '' });
      const options = opts(tmpDir, rules(tmpDir));

      vi.useFakeTimers();
      try {
        const first = await crawl(options);
        expect(first).toContain('file1.js');

        await fs.writeFile(path.join(tmpDir, 'file2.js'), '');

        const second = await crawl(options);
        expect(second).toContain('file1.js');
        expect(second).not.toContain('file2.js');

        await vi.advanceTimersByTimeAsync(6000);

        const third = await crawl(options);
        expect(third).toContain('file1.js');
        expect(third).toContain('file2.js');
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】スロットル中に再利用するスナップショットにも maxFiles の上限が適用されたままであること
    // （'.' + ファイル 1 件 = 2 件）を確認する。
    it('should preserve maxFiles cap on throttled non-git fallback reads', async () => {
      failAllCommands();
      tmpDir = await createTmpDir({
        'file1.js': '',
        'file2.js': '',
        'file3.js': '',
      });
      const options = opts(tmpDir, rules(tmpDir), { maxFiles: 1 });

      const first = await crawl(options);
      expect(first).toHaveLength(2);
      expect(first).toEqual(expect.arrayContaining(['.', 'file1.js']));

      await fs.writeFile(path.join(tmpDir, 'file4.js'), '');

      const second = await crawl(options);
      expect(second).toHaveLength(2);
      expect(second).toEqual(first);
    });
  });

  // 【補足】.git/index の更新時刻（mtime）による変更検知のテスト。git add / commit / checkout などで
  // index が書き換わると mtime が進むので、スロットル期間内でも再クロールする。
  // fs.utimes で mtime を 60 秒先に設定し、index が更新された状況を擬似的に作る。
  describe('mtime-based change detection', () => {
    beforeEach(() => {
      cache.clear();
    });

    it('should re-crawl when git index mtime changes', async () => {
      tmpDir = await createTmpDir({ 'file1.js': '' });
      await initGitRepo(tmpDir);
      const options = opts(tmpDir, rules(tmpDir));

      const results1 = await crawl(options);
      expect(results1.length).toBeGreaterThan(0);

      await fs.writeFile(path.join(tmpDir, 'file2.js'), '');
      const futureTime = new Date(Date.now() + 60_000);
      await fs.utimes(
        path.join(tmpDir, '.git', 'index'),
        futureTime,
        futureTime,
      );

      const results2 = await crawl(options);
      expect(results2).toContain('file2.js');
      expect(results2).not.toEqual(results1);
    });

    // 【補足】git worktree やサブモジュールでは、作業ツリーの `.git` はディレクトリではなく
    // 「gitdir: <実体のパス>」と書かれたファイルになる。crawler.ts がそれを辿って実体の index の
    // mtime を監視できることを、手作りの worktree 構成と偽の git コマンドで確認する。
    it('should re-crawl git worktrees when the gitdir index changes', async () => {
      tmpDir = await createTmpDir({});
      const worktreeDir = path.join(tmpDir, 'worktree');
      const gitDir = path.join(tmpDir, 'gitdir');

      await fs.mkdir(worktreeDir, { recursive: true });
      await fs.mkdir(gitDir, { recursive: true });
      await fs.writeFile(path.join(gitDir, 'index'), 'initial');
      await fs.writeFile(path.join(worktreeDir, '.git'), 'gitdir: ../gitdir\n');
      await fs.writeFile(path.join(worktreeDir, 'tracked.txt'), '');

      let includeExtraFile = false;
      __setCommandRunnerForTests(
        async (
          command: string,
          args: string[],
          cwd: string,
        ): Promise<{ success: boolean; lines: string[] }> => {
          if (command !== 'git') {
            return { success: false, lines: [] };
          }

          if (args.includes('rev-parse') && args.includes('--show-toplevel')) {
            expect(cwd).toBe(worktreeDir);
            return { success: true, lines: [worktreeDir] };
          }

          if (args.includes('ls-files') && args.includes('--cached')) {
            return {
              success: true,
              lines: includeExtraFile
                ? ['tracked.txt', 'new-file.txt']
                : ['tracked.txt'],
            };
          }

          if (args.includes('ls-files') && args.includes('--others')) {
            return { success: true, lines: [] };
          }

          return { success: false, lines: [] };
        },
      );

      const options = opts(worktreeDir, rules(worktreeDir));

      const first = await crawl(options);
      expect(first).toEqual(expect.arrayContaining(['.', 'tracked.txt']));
      expect(first).not.toContain('new-file.txt');

      includeExtraFile = true;
      await fs.writeFile(path.join(worktreeDir, 'new-file.txt'), '');
      const futureTime = new Date(Date.now() + 60_000);
      await fs.utimes(path.join(gitDir, 'index'), futureTime, futureTime);

      const second = await crawl(options);
      expect(second).toEqual(
        expect.arrayContaining(['.', 'tracked.txt', 'new-file.txt']),
      );
    });
  });
}, 30_000);

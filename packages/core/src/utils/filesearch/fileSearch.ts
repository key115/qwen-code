/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の @-補完（`@` に続けてファイルパスを入力する機能）や
// VS Code 拡張のファイル候補表示で使うファイル検索エンジン。
// - 主な呼び出し元: packages/cli/src/ui/hooks/useAtCompletion.ts、
//   packages/vscode-ide-companion/src/webview/handlers/FileMessageHandler.ts（どちらも FileSearchFactory.create()）。
// - 2 種類の実装を FileSearchFactory で切り替える:
//   (1) RecursiveFileSearch: 起動時にワークスペース全体をクロール（crawler.ts）し、
//       glob パターンなら picomatch、それ以外は fzf（fzfWorkerHandle.ts）であいまい検索する。
//   (2) DirectoryFileSearch: 検索のたびに入力パスのディレクトリ 1 階層だけを列挙する軽量版。
// - ignore ルール（.gitignore / .qwenignore 等）は ignore.ts、検索結果のメモ化は result-cache.ts が担当。
// - ディレクトリは末尾 `/` 付きの相対パスで表現される（crawler.ts の出力形式）。

import path from 'node:path';
import picomatch from 'picomatch';
import type { Ignore } from './ignore.js';
import { loadIgnoreRules } from './ignore.js';
import { ResultCache } from './result-cache.js';
import { crawl } from './crawler.js';
import type { FzfResultItem } from 'fzf';
import { FzfWorkerHandle } from './fzfWorkerHandle.js';
import { unescapePath } from '../paths.js';

/**
 * Safety cap on the number of file entries the recursive crawler will
 * materialise in memory. Without this, workspaces with millions of files
 * (e.g. missing .gitignore, huge node_modules trees) can push Node.js past
 * its heap limit and crash with an OOM.  100 000 entries is generous enough
 * for virtually all real projects while keeping peak memory well under 100 MB.
 *
 * 日本語
 * 再帰クローラーがメモリ上に展開するファイルエントリ数の安全上限。
 * これが無いと、数百万ファイルを持つワークスペース（例: .gitignore が無い、巨大な node_modules ツリー）
 * で Node.js がヒープ上限を超え、OOM（メモリ不足）でクラッシュしうる。100 000 件は
 * ほぼすべての実プロジェクトに十分な余裕がありつつ、ピークメモリを 100 MB を大きく下回る水準に保てる。
 */
const MAX_CRAWL_FILES = 100_000;

// 【補足】検索エンジン生成時の設定。
// - projectRoot: 検索の基点ディレクトリ（結果はここからの相対パス）
// - ignoreDirs / useGitignore / useQwenignore / customIgnoreFiles: 除外ルールの指定（ignore.ts の loadIgnoreRules へ渡す）
// - cache / cacheTtl: クロール結果をプロセス内キャッシュ（crawlCache.ts）に保持するか、その TTL（秒）
// - enableRecursiveFileSearch: true なら RecursiveFileSearch、false なら DirectoryFileSearch
// - enableFuzzySearch: false 以外なら fzf によるあいまい検索を有効化
// - maxDepth: クロールする最大深さ（undefined なら無制限）
export interface FileSearchOptions {
  projectRoot: string;
  ignoreDirs: string[];
  useGitignore: boolean;
  useQwenignore: boolean;
  customIgnoreFiles?: string[];
  cache: boolean;
  cacheTtl: number;
  enableRecursiveFileSearch: boolean;
  enableFuzzySearch: boolean;
  maxDepth?: number;
}

// 【補足】検索が AbortSignal で中断されたことを表す専用例外。呼び出し側（useAtCompletion.ts）は
// error.name === 'AbortError' でこれを判別し、入力更新による正常なキャンセルとして扱う。
export class AbortError extends Error {
  constructor(message = 'Search aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

/**
 * Filters a list of paths based on a given pattern.
 *
 * 日本語
 * 指定されたパターンでパスのリストを絞り込む。
 *
 * 【補足】picomatch のオプション: dot = ドットファイルも対象、contains = パスの一部に一致すれば可
 * （前方一致・完全一致でなくてよい）、nocase = 大文字小文字を区別しない。
 * 結果は「ディレクトリ（末尾 `/`）を先、その後ファイル」の順で、各グループ内は文字コード順に並ぶ。
 * @param allPaths The list of all paths to filter.（絞り込み対象の全パスのリスト）
 * @param pattern The picomatch pattern to filter by.（絞り込みに使う picomatch パターン）
 * @param signal An AbortSignal to cancel the operation.（処理をキャンセルするための AbortSignal）
 * @returns A promise that resolves to the filtered and sorted list of paths.（絞り込み・ソート済みのパスのリストで解決される Promise）
 */
export async function filter(
  allPaths: string[],
  pattern: string,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const patternFilter = picomatch(pattern, {
    dot: true,
    contains: true,
    nocase: true,
  });

  const results: string[] = [];
  for (const [i, p] of allPaths.entries()) {
    // Yield control to the event loop periodically to prevent blocking.
    // ブロッキングを防ぐため、定期的にイベントループへ制御を譲る。
    // 【補足】1000 件ごとに setImmediate で一度 await し、UI（Ink の描画）やキー入力処理を進められるようにする。
    // そのタイミングで中断シグナルも確認し、中断済みなら AbortError を投げる。
    if (i % 1000 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      if (signal?.aborted) {
        throw new AbortError();
      }
    }

    if (patternFilter(p)) {
      results.push(p);
    }
  }

  results.sort((a, b) => {
    const aIsDir = a.endsWith('/');
    const bIsDir = b.endsWith('/');

    if (aIsDir && !bIsDir) return -1;
    if (!aIsDir && bIsDir) return 1;

    // This is 40% faster than localeCompare and the only thing we would really
    // gain from localeCompare is case-sensitive sort
    // localeCompare より 40% 高速であり、localeCompare を使って得られるのは
    // 大文字小文字を考慮したソートくらいしかない。
    return a < b ? -1 : a > b ? 1 : 0;
  });

  return results;
}

// 【補足】search() 1 回ごとのオプション。signal は入力が変わった際に古い検索を中断するため、
// maxResults は返す件数の上限（未指定なら無制限）。
export interface SearchOptions {
  signal?: AbortSignal;
  maxResults?: number;
}

// 【補足】ファイル検索エンジンの共通インターフェース。initialize() を一度 await してから
// search() を何度でも呼ぶ、という利用順序を前提とする。
export interface FileSearch {
  initialize(): Promise<void>;
  search(pattern: string, options?: SearchOptions): Promise<string[]>;
  /**
   * Release any worker / native resources held by this search instance.
   * Optional because the directory-only path holds no such resources.
   * Implementations must be safe to call multiple times.
   *
   * 日本語
   * この検索インスタンスが保持するワーカー / ネイティブリソースを解放する。
   * ディレクトリ単位の検索経路はそうしたリソースを持たないため、オプショナル（`?`）にしている。
   * 実装は複数回呼ばれても安全でなければならない。
   * 【補足】呼び出し側は `instance.dispose?.()` のようにオプショナル呼び出しで使う。
   */
  dispose?(): Promise<void>;
}

// 【補足】ワークスペース全体を事前にクロールしておく検索エンジン。
// initialize() でクロール → ResultCache と fzf インスタンスを構築し、search() では
// 1) ResultCache で完全一致のキャッシュを確認、2) なければ glob なら picomatch、それ以外なら fzf で絞り込み、
// 3) ignore のファイルフィルタで除外しつつ maxResults 件まで返す。
class RecursiveFileSearch implements FileSearch {
  private ignore: Ignore | undefined;
  private resultCache: ResultCache | undefined;
  private allFiles: string[] = [];
  private fzf: FzfWorkerHandle | undefined;

  constructor(private readonly options: FileSearchOptions) {}

  async initialize(): Promise<void> {
    this.ignore = loadIgnoreRules(this.options);
    this.allFiles = await crawl({
      crawlDirectory: this.options.projectRoot,
      cwd: this.options.projectRoot,
      ignore: this.ignore,
      useGitignore: this.options.useGitignore,
      cache: this.options.cache,
      cacheTtl: this.options.cacheTtl,
      maxDepth: this.options.maxDepth,
      maxFiles: MAX_CRAWL_FILES,
    });
    await this.buildResultCache();
  }

  // 【補足】先にフィールドを undefined にしてから dispose するため、2 回目以降の呼び出しは
  // handle が undefined となり何もしない（多重呼び出しに安全）。
  async dispose(): Promise<void> {
    const handle = this.fzf;
    this.fzf = undefined;
    await handle?.dispose();
  }

  async search(
    pattern: string,
    options: SearchOptions = {},
  ): Promise<string[]> {
    // Check if engine is properly initialized.
    // If fuzzy search is enabled (or undefined, default true), fzf must be initialized.
    //
    // 日本語
    // エンジンが正しく初期化されているか確認する。
    // あいまい検索が有効（または未指定 = デフォルト true）なら、fzf が初期化済みでなければならない。
    // 【補足】dispose() 後に search() を呼ぶと fzf が undefined になっているため、ここで例外になる。
    if (
      !this.resultCache ||
      (!this.fzf && this.options.enableFuzzySearch !== false) ||
      !this.ignore
    ) {
      throw new Error('Engine not initialized. Call initialize() first.');
    }

    // 【補足】シェル用のバックスラッシュエスケープ（例: `my\ file`）を外す。空文字なら全件一致の '*' に置き換える。
    pattern = unescapePath(pattern) || '*';

    // 【補足】ResultCache.get() は、完全一致のキャッシュがあればそれを（isExactMatch=true）、
    // なければ「現在のパターンの接頭辞にあたる既存キャッシュ」か全ファイルを候補として返す。
    let filteredCandidates;
    const { files: candidates, isExactMatch } =
      await this.resultCache!.get(pattern);

    if (isExactMatch) {
      // Use the cached result.
      // キャッシュ済みの結果を使う。
      filteredCandidates = candidates;
    } else {
      let shouldCache = true;
      // 【補足】`*` を含む glob パターン、またはあいまい検索無効時は picomatch で候補を絞り込む。
      // それ以外は fzf で検索するが、fzf は初期化時の全ファイルを対象にするため、
      // ここで得た candidates（接頭辞キャッシュによる絞り込み）は fzf 経路では使われない。
      if (pattern.includes('*') || !this.fzf) {
        filteredCandidates = await filter(candidates, pattern, options.signal);
      } else {
        // Pass a generous limit to the worker so results are trimmed before
        // IPC serialization — avoids sending 50k+ entries across postMessage
        // when only ~72 are displayed. The 200 cap leaves headroom for
        // downstream ignore-filter to drop entries without starving results.
        //
        // 日本語
        // ワーカーには余裕のある上限を渡し、IPC のシリアライズ前に結果を切り詰めさせる —
        // 表示されるのは約 72 件だけなのに、postMessage で 5 万件以上を送るのを避けるため。
        // 200 という下限は、後段の ignore フィルタが要素を落としても結果が不足しないための余裕である。
        // 【補足】上限 = max(200, maxResults × 3)。fzf の検索が失敗した場合は空配列を返し、
        // 誤った（空の）結果をキャッシュしないよう shouldCache を false にする。
        const fzfLimit = Math.max(200, (options.maxResults ?? 200) * 3);
        filteredCandidates = await this.fzf
          .find(pattern, fzfLimit)
          .then((results: Array<FzfResultItem<string>>) =>
            results.map((entry: FzfResultItem<string>) => entry.item),
          )
          .catch(() => {
            shouldCache = false;
            return [];
          });
      }

      if (shouldCache) {
        this.resultCache!.set(pattern, filteredCandidates);
      }
    }

    // 【補足】最終フィルタ: fileFilter は「ignore 対象なら true」を返す述語なので、false のものだけ残す。
    // ルートを表す '.' は候補から除く。1000 件ごとにイベントループへ譲りつつ中断を確認する。
    const fileFilter = this.ignore.getFileFilter();
    const results: string[] = [];
    for (const [i, candidate] of filteredCandidates.entries()) {
      if (i % 1000 === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        if (options.signal?.aborted) {
          throw new AbortError();
        }
      }

      if (results.length >= (options.maxResults ?? Infinity)) {
        break;
      }
      if (candidate === '.') {
        continue;
      }
      if (!fileFilter(candidate)) {
        results.push(candidate);
      }
    }
    return results;
  }

  private async buildResultCache(): Promise<void> {
    this.resultCache = new ResultCache(this.allFiles);
    // Initialize fuzzy search if enabled (or undefined, default true).
    // あいまい検索が有効（または未指定 = デフォルト true）なら初期化する。
    if (this.options.enableFuzzySearch !== false) {
      // The v1 algorithm is much faster since it only looks at the first
      // occurrence of the pattern. We use it for search spaces that have >20k
      // files, because the v2 algorithm is just too slow in those cases.
      //
      // Construction is the actual main-thread freeze on large workspaces
      // (the AsyncFzf constructor is misleadingly named — it runs sync
      // during `new`). FzfWorkerHandle hosts the instance in a
      // worker_threads worker once the file count crosses ~5k; below that
      // it stays in-thread because worker spawn + IPC overhead exceeds the
      // construction cost.
      //
      // 日本語
      // v1 アルゴリズムはパターンの最初の出現しか見ないため、はるかに高速である。
      // v2 アルゴリズムでは遅すぎるため、2 万ファイルを超える検索空間では v1 を使う。
      //
      // 大規模ワークスペースでメインスレッドを実際に固まらせているのは構築処理である
      // （AsyncFzf のコンストラクタは名前が紛らわしく、`new` の間に同期的に実行される）。
      // FzfWorkerHandle はファイル数が約 5k を超えるとインスタンスを worker_threads のワーカーに置く。
      // それ未満では、ワーカー起動 + IPC のオーバーヘッドの方が構築コストを上回るためスレッド内に留める。
      this.fzf = await FzfWorkerHandle.create(this.allFiles, {
        fuzzy: this.allFiles.length > 20000 ? 'v1' : 'v2',
      });
    }
  }
}

// 【補足】事前クロールを行わない軽量な検索エンジン（enableRecursiveFileSearch=false のとき）。
// search() のたびに、パターンが指すディレクトリ（`src/fo` なら `src/`）の直下だけを
// crawl(maxDepth: 0) で列挙し、picomatch で絞り込む。fzf は使わない。
class DirectoryFileSearch implements FileSearch {
  private ignore: Ignore | undefined;

  constructor(private readonly options: FileSearchOptions) {}

  async initialize(): Promise<void> {
    this.ignore = loadIgnoreRules(this.options);
  }

  async search(
    pattern: string,
    options: SearchOptions = {},
  ): Promise<string[]> {
    if (!this.ignore) {
      throw new Error('Engine not initialized. Call initialize() first.');
    }
    pattern = pattern || '*';

    // 【補足】パターンが `/` で終わればそれ自体を、そうでなければ親ディレクトリを列挙対象にする。
    // listingProjectRoot はプロジェクトルート直下を列挙しているかどうか（ルート直下のみサブディレクトリも候補に含める）。
    const dir = pattern.endsWith('/') ? pattern : path.dirname(pattern);
    const crawlDirectory = path.join(this.options.projectRoot, dir);
    const listingProjectRoot =
      path.resolve(crawlDirectory) === path.resolve(this.options.projectRoot);

    const results = await crawl({
      crawlDirectory,
      cwd: this.options.projectRoot,
      maxDepth: 0,
      ignore: this.ignore,
      useGitignore: this.options.useGitignore,
      cache: this.options.cache,
      cacheTtl: this.options.cacheTtl,
    });

    const filteredResults = await filter(results, pattern, options.signal);

    const fileFilter = this.ignore.getFileFilter();
    const finalResults: string[] = [];
    for (const candidate of filteredResults) {
      if (finalResults.length >= (options.maxResults ?? Infinity)) {
        break;
      }
      if (candidate === '.') {
        continue;
      }
      if (candidate.endsWith('/') && !listingProjectRoot) {
        continue;
      }
      if (!fileFilter(candidate)) {
        finalResults.push(candidate);
      }
    }
    return finalResults;
  }
}

// 【補足】オプションに応じて検索エンジン実装を選ぶファクトリ（Java の Factory パターンと同じ）。
// 実装クラスは export せず、呼び出し側には FileSearch インターフェースだけを公開する。
export class FileSearchFactory {
  static create(options: FileSearchOptions): FileSearch {
    if (options.enableRecursiveFileSearch) {
      return new RecursiveFileSearch(options);
    }
    return new DirectoryFileSearch(options);
  }
}

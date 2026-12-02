/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import picomatch from 'picomatch';

// 【補足】このファイルの役割: ファイル検索（@ 補完などのファジー検索）の結果をメモリ上にキャッシュする。
// 同じクエリの再検索を即座に返すだけでなく、「foo」→「foobar」のように入力が伸びていく
// インクリメンタル検索で、前回の絞り込み結果を検索母集団として再利用できるようにする。
// 呼び出し元: packages/core/src/utils/filesearch/fileSearch.ts（buildResultCache() で生成し、
// search() で get()/set() を呼ぶ）。キャッシュは initialize()（クロール）のたびに新しく作られる（個別の無効化 API は無い）。

/**
 * Implements an in-memory cache for file search results.
 * This cache optimizes subsequent searches by leveraging previously computed results.
 *
 * 日本語
 * ファイル検索結果のインメモリキャッシュを実装する。
 * 以前に計算した結果を活用して、後続の検索を最適化する。
 */
export class ResultCache {
  // 【補足】キー: 検索クエリ文字列、値: そのクエリにマッチしたファイルパス一覧。
  private readonly cache: Map<string, string[]>;
  // 【補足】ヒット/ミス回数。このファイル内では加算のみで読み出し箇所は無い（統計・デバッグ用と思われる）【推測】。
  private hits = 0;
  private misses = 0;

  // 【補足】`private readonly allFiles` はコンストラクタ引数プロパティ（parameter property）という TypeScript 構文で、
  // 引数宣言と同時に同名のフィールドを定義・代入する（Java でフィールド宣言＋this.allFiles = allFiles を書くのと同じ）。
  // allFiles はクロールで得た全ファイル一覧で、キャッシュに使える基点が無いときの検索母集団になる。
  constructor(private readonly allFiles: string[]) {
    this.cache = new Map();
  }

  /**
   * Retrieves cached search results for a given query, or provides a base set
   * of files to search from.
   *
   * 日本語
   * 指定クエリのキャッシュ済み検索結果を取得する。無ければ、検索の起点となるファイル集合を提供する。
   * 【補足】戻り値の使い分け:
   * - isExactMatch=true: files はそのクエリの確定結果。呼び出し側はそのまま返せる。
   * - isExactMatch=false: files は「この中から絞り込めばよい」候補集合（前方一致する既存クエリの結果、
   *   または全ファイル）。呼び出し側（fileSearch.ts）が fzf/picomatch で絞り込み、set() で保存する。
   * 内部に await は無いが async にしているため、戻り値は常に Promise になる（呼び出し側は await する）。
   * @param query The search query pattern. （検索クエリのパターン）
   * @returns An object containing the files to search and a boolean indicating
   *          if the result is an exact cache hit.
   *          （検索対象ファイルと、完全一致のキャッシュヒットかどうかを示す真偽値を含むオブジェクト）
   */
  async get(
    query: string,
  ): Promise<{ files: string[]; isExactMatch: boolean }> {
    const isCacheHit = this.cache.has(query);

    if (isCacheHit) {
      this.hits++;
      return { files: this.cache.get(query)!, isExactMatch: true };
    }

    this.misses++;

    // This is the core optimization of the memory cache.
    // If a user first searches for "foo", and then for "foobar",
    // we don't need to search through all files again. We can start
    // from the results of the "foo" search.
    // This finds the most specific, already-cached query that is a prefix
    // of the current query.
    //
    // 日本語
    // これがメモリキャッシュの中核となる最適化である。
    // ユーザーが最初に "foo" を検索し、次に "foobar" を検索した場合、
    // 全ファイルを再び検索する必要はない。"foo" の検索結果から始めればよい。
    // ここでは、現在のクエリの接頭辞（prefix）になっているキャッシュ済みクエリのうち、
    // 最も具体的な（最も長い）ものを探す。
    // 【補足】glob 構文（* や ? など）を含むクエリは「接頭辞が一致 ⇒ 結果が部分集合」が成り立たないため、
    // 現在のクエリ・キャッシュ側のキーのどちらかが glob なら基点として使わない。
    // `this.cache?.keys?.() ?? []` はオプショナルチェーンと null 合体演算子による防御的な書き方
    // （cache は常に存在するので実質 this.cache.keys() と同じ）。
    let bestBaseQuery = '';
    if (!hasGlobSyntax(query)) {
      for (const key of this.cache?.keys?.() ?? []) {
        if (
          !hasGlobSyntax(key) &&
          query.startsWith(key) &&
          key.length > bestBaseQuery.length
        ) {
          bestBaseQuery = key;
        }
      }
    }

    const filesToSearch = bestBaseQuery
      ? this.cache.get(bestBaseQuery)!
      : this.allFiles;

    return { files: filesToSearch, isExactMatch: false };
  }

  /**
   * Stores search results in the cache.
   *
   * 日本語
   * 検索結果をキャッシュに保存する。
   * 【補足】件数上限や有効期限（TTL）は無い。インスタンス自体が fileSearch.ts の initialize()（クロール）時に作り直される。
   * @param query The search query pattern. （検索クエリのパターン）
   * @param results The matching file paths to cache. （キャッシュするマッチしたファイルパス）
   */
  set(query: string, results: string[]): void {
    this.cache.set(query, results);
  }
}

// 【補足】picomatch.scan() でクエリを解析し、glob 構文（*, ?, [..], {..} など）を含むかを返す。
function hasGlobSyntax(query: string): boolean {
  return picomatch.scan(query).isGlob;
}

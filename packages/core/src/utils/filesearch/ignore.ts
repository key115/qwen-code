/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import ignore from 'ignore';
import picomatch from 'picomatch';
import { getQwenIgnoreFileNames } from '../qwenIgnoreParser.js';
import { createDebugLogger } from '../debugLogger.js';

// 【補足】このファイルの役割: ファイル検索（@ 補完などのファジー検索）で使う除外ルールを構築する。
// - loadIgnoreRules(): プロジェクト直下の .gitignore / .qwenignore（＋カスタム除外ファイル）と
//   ignoreDirs を読み込み、Ignore インスタンスにまとめる。
// - Ignore クラス: npm パッケージ `ignore`（.gitignore 互換マッチャ）をディレクトリ用・ファイル用に
//   2 つ持ち、クロール時の枝刈り（ディレクトリ単位）と最終フィルタ（ファイル単位）を分けて提供する。
// 主な呼び出し元: packages/core/src/utils/filesearch/fileSearch.ts（initialize() 等で loadIgnoreRules を呼ぶ）、
// packages/core/src/utils/filesearch/crawler.ts（getDirectoryFilter / getFileFilter / getFingerprint を使用）。

// 【補足】パス末尾のセグメントにドット（拡張子らしきもの）を含むかを判定する picomatch のマッチャ関数。
// 拡張子の無いパターンは「ディレクトリかもしれない」とみなして dirIgnorer にも登録するために使う（add() 参照）。
const hasFileExtension = picomatch('**/*[*.]*');
const debugLogger = createDebugLogger('FILE_SEARCH_IGNORE');

// 【補足】loadIgnoreRules() の入力オプション。
// - projectRoot: 除外ファイル（.gitignore 等）を探すプロジェクトのルートディレクトリ
// - useGitignore / useQwenignore: それぞれの除外ファイルを読み込むかどうか（設定由来のフラグ）
// - customIgnoreFiles: .qwenignore に加えて読むユーザー指定の除外ファイル名（任意、`?` はオプショナル）
// - ignoreDirs: 常に除外するディレクトリ名の一覧（.git は自動で追加される）
export interface LoadIgnoreRulesOptions {
  projectRoot: string;
  useGitignore: boolean;
  useQwenignore: boolean;
  customIgnoreFiles?: string[];
  ignoreDirs: string[];
}

// 【補足】除外ルール一式を読み込んで Ignore を返す。処理の流れ:
// 1. useGitignore なら projectRoot/.gitignore を読み、add() で「本体」のパターンとして登録する。
// 2. useQwenignore なら .qwenignore と customIgnoreFiles を順に読み、各ファイルを addSource() で
//    「独立したソース」として登録する（ファイルごとに別の Ignore を持つ。理由は addSource() の補足参照）。
// 3. 最後に '.git' と ignoreDirs を末尾スラッシュ付き（ディレクトリパターン）にして add() する。
// ファイルが存在しない場合は黙ってスキップする（readIgnoreFile が undefined を返す）。
export function loadIgnoreRules(options: LoadIgnoreRulesOptions): Ignore {
  const ignorer = new Ignore();
  if (options.useGitignore) {
    const gitignorePath = path.join(options.projectRoot, '.gitignore');
    const gitignoreContent = readIgnoreFile(gitignorePath);
    if (gitignoreContent !== undefined) {
      ignorer.add(gitignoreContent);
    }
  }

  if (options.useQwenignore) {
    for (const ignoreFileName of getQwenIgnoreFileNames(
      options.customIgnoreFiles,
    )) {
      const qwenignorePath = path.join(options.projectRoot, ignoreFileName);
      const qwenignoreContent = readIgnoreFile(qwenignorePath);
      if (qwenignoreContent !== undefined) {
        ignorer.addSource(qwenignoreContent);
      }
    }
  }

  const ignoreDirs = ['.git', ...options.ignoreDirs];
  ignorer.add(
    ignoreDirs.map((dir) => {
      if (dir.endsWith('/')) {
        return dir;
      }
      return `${dir}/`;
    }),
  );

  return ignorer;
}

// 【補足】除外ファイルを UTF-8 で同期読み込みする。ファイルが無い（ENOENT）のは普通のことなので
// 何もログせず undefined を返し、それ以外のエラー（権限不足など）は警告ログを出してから undefined を返す。
// つまり読み込み失敗で検索全体が止まることはない。
// `_error as NodeJS.ErrnoException` は TypeScript の型アサーション（Java のキャストに近いが実行時チェックは無い）。
function readIgnoreFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (_error) {
    const error = _error as NodeJS.ErrnoException;
    if (error.code !== 'ENOENT') {
      debugLogger.warn(`Failed to read ${filePath}: ${error.message}`);
    }
    return undefined;
  }
}

// 【補足】除外判定をまとめるクラス。内部状態:
// - allPatterns: 登録された全パターン（フィンガープリント＝キャッシュキー生成用）
// - dirIgnorer: ディレクトリの枝刈り用マッチャ（明示的な "dir/" パターン＋拡張子の無い曖昧パターン）
// - fileIgnorer: ファイルの最終判定用マッチャ（"dir/" 以外の全パターン）
// - sourceIgnorers: addSource() で追加された、ファイルごとに独立した子 Ignore のリスト
// 判定はいずれも「本体のマッチャ OR いずれかの子 Ignore」で除外とみなす。
export class Ignore {
  private readonly allPatterns: string[] = [];
  private dirIgnorer = ignore();
  private fileIgnorer = ignore();
  private readonly sourceIgnorers: Ignore[] = [];

  /**
   * Adds one or more ignore patterns.
   * @param patterns A single pattern string or an array of pattern strings.
   *                 Each pattern can be a glob-like string similar to .gitignore rules.
   * （単一のパターン文字列、またはパターン文字列の配列。各パターンは .gitignore ルールに似た glob 風の文字列）
   * @returns The `Ignore` instance for chaining. （メソッドチェーン用に `Ignore` インスタンス自身を返す）
   *
   * 日本語
   * 1 つ以上の除外パターンを追加する。
   * 【補足】文字列で渡された場合は改行（\r\n / \n）で分割し、空行と `#` で始まるコメント行は無視する。
   * 末尾が '/' で '!'（否定）でないパターンはディレクトリ専用として dirIgnorer にだけ登録する。
   * それ以外は fileIgnorer に登録し、拡張子が無ければ dirIgnorer にも登録する。
   * 戻り値の型 `this` は TypeScript の多態的 this 型で、サブクラスでもチェーンが型安全に書ける。
   */
  add(patterns: string | string[]): this {
    if (typeof patterns === 'string') {
      patterns = patterns.split(/\r?\n/);
    }

    for (const p of patterns) {
      const pattern = p.trim();

      if (pattern === '' || pattern.startsWith('#')) {
        continue;
      }

      this.allPatterns.push(pattern);

      const isPositiveDirPattern =
        pattern.endsWith('/') && !pattern.startsWith('!');

      if (isPositiveDirPattern) {
        this.dirIgnorer.add(pattern);
      } else {
        // An ambiguous pattern (e.g., "build") could match a file or a
        // directory. To optimize the file system crawl, we use a heuristic:
        // patterns without a dot in the last segment are included in the
        // directory exclusion check.
        //
        // This heuristic can fail. For example, an ignore pattern of "my.assets"
        // intended to exclude a directory will not be treated as a directory
        // pattern because it contains a ".". This results in crawling a
        // directory that should have been excluded, reducing efficiency.
        // Correctness is still maintained. The incorrectly crawled directory
        // will be filtered out by the final ignore check.
        //
        // For maximum crawl efficiency, users should explicitly mark directory
        // patterns with a trailing slash (e.g., "my.assets/").
        //
        // 日本語
        // 曖昧なパターン（例: "build"）はファイルにもディレクトリにもマッチし得る。
        // ファイルシステムのクロール（走査）を効率化するため、ヒューリスティックを使う:
        // 最後のセグメントにドットを含まないパターンは、ディレクトリ除外チェックにも含める。
        //
        // このヒューリスティックは外れることがある。例えば、ディレクトリを除外する意図の
        // "my.assets" というパターンは "." を含むため、ディレクトリパターンとして扱われない。
        // その結果、本来除外すべきディレクトリを走査してしまい効率が落ちる。
        // ただし正しさは保たれる。誤って走査されたディレクトリの中身は、最後のファイル除外チェックで
        // 取り除かれるからである。
        //
        // クロール効率を最大にしたい場合、ユーザーはディレクトリパターンに明示的に
        // 末尾スラッシュを付けるべきである（例: "my.assets/"）。
        this.fileIgnorer.add(pattern);
        if (!hasFileExtension(pattern)) {
          this.dirIgnorer.add(pattern);
        }
      }
    }

    return this;
  }

  // 【補足】パターン群を「独立したソース（1 つの除外ファイル）」として追加する。
  // add() と違い、新しい子 Ignore を作ってそこに登録するため、そのファイル内の否定パターン（`!foo`）は
  // 同じファイル内のパターンにしか効かない。例えば .cursorignore の `!secret.txt` が
  // .qwenignore の `secret.txt` を打ち消す（除外を解除する）ことはできない（ignore.test.ts の
  // "should not let custom ignore negations unignore .qwenignore matches" で検証）。
  // パターンが空（空ファイル・コメントのみ）なら何も登録しない。
  addSource(patterns: string | string[]): this {
    const sourceIgnorer = new Ignore().add(patterns);
    if (!sourceIgnorer.isEmpty()) {
      this.sourceIgnorers.push(sourceIgnorer);
    }
    return this;
  }

  /**
   * Returns a predicate that matches explicit directory ignore patterns (patterns ending with '/').
   *
   * 日本語
   * 明示的なディレクトリ除外パターン（'/' で終わるパターン）にマッチする判定関数（述語）を返す。
   * 【注意: 実装との差異】実際には拡張子の無い曖昧パターン（例: "build"）も dirIgnorer に入っているので
   * （add() 参照）、'/' で終わるパターンだけでなくそれらにもマッチする。
   * crawler.ts がディレクトリを降りる前の枝刈りに使う。呼び出しごとに新しい関数を返す。
   * @returns {(dirPath: string) => boolean}
   */
  getDirectoryFilter(): (dirPath: string) => boolean {
    return (dirPath: string) => this.isDirectoryIgnored(dirPath);
  }

  /**
   * Returns a predicate that matches file ignore patterns (all patterns not ending with '/').
   * Note: This may also match directories if a file pattern matches a directory name, but all explicit directory patterns are handled by getDirectoryFilter.
   *
   * 日本語
   * ファイル除外パターン（'/' で終わらないすべてのパターン）にマッチする判定関数を返す。
   * 注意: ファイルパターンがディレクトリ名にマッチする場合はディレクトリにもマッチし得るが、
   * 明示的なディレクトリパターンはすべて getDirectoryFilter 側で扱われる。
   * 【補足】crawler.ts と fileSearch.ts が、検索候補の最終的な除外判定に使う。
   * @returns {(filePath: string) => boolean}
   */
  getFileFilter(): (filePath: string) => boolean {
    return (filePath: string) => this.isFileIgnored(filePath);
  }

  /**
   * Returns a string representing the current set of ignore patterns.
   * This can be used to generate a unique identifier for the ignore configuration,
   * useful for caching purposes.
   *
   * 日本語
   * 現在の除外パターン集合を表す文字列を返す。
   * 除外設定の一意な識別子の生成に使え、キャッシュ用途に便利である。
   * 【補足】crawler.ts がクロール結果キャッシュのキーの一部として使う。除外ルールが変われば
   * フィンガープリントも変わるので、古いクロール結果が再利用されない。子ソースの指紋も再帰的に含める。
   * @returns A string fingerprint of the ignore patterns. （除外パターンの文字列フィンガープリント）
   */
  getFingerprint(): string {
    return JSON.stringify({
      patterns: this.allPatterns,
      sources: this.sourceIgnorers.map((sourceIgnorer) =>
        sourceIgnorer.getFingerprint(),
      ),
    });
  }

  // 【補足】本体の dirIgnorer か、いずれかの子ソースが除外と判定すれば true（OR 結合）。
  // isFileIgnored() も同じ構造。子ソースは再帰的に同じメソッドで判定される。
  private isDirectoryIgnored(dirPath: string): boolean {
    return (
      this.dirIgnorer.ignores(dirPath) ||
      this.sourceIgnorers.some((sourceIgnorer) =>
        sourceIgnorer.isDirectoryIgnored(dirPath),
      )
    );
  }

  private isFileIgnored(filePath: string): boolean {
    return (
      this.fileIgnorer.ignores(filePath) ||
      this.sourceIgnorers.some((sourceIgnorer) =>
        sourceIgnorer.isFileIgnored(filePath),
      )
    );
  }

  private isEmpty(): boolean {
    return this.allPatterns.length === 0 && this.sourceIgnorers.length === 0;
  }
}

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GitIgnoreParser,
  type GitIgnoreFilter,
} from '../utils/gitIgnoreParser.js';
import {
  IgnoreFileParser,
  type IgnoreFileFilter,
} from '../utils/ignoreFileParser.js';
import { isGitRepository } from '../utils/gitUtils.js';
import { BRAND_IGNORE_FILE_NAME } from '../config/constants.js';
import { isNodeError } from '../utils/errors.js';
import { runLogger } from '../utils/runLogger.js';
import fs from 'node:fs';
import * as path from 'node:path';

// 【補足】このファイルの役割: プロジェクト内のファイルを列挙・検索するときに、
// 「無視すべきパス」を判定するサービス。無視ルールは 3 種類:
// - .gitignore（Git リポジトリの場合のみ）
// - ブランドの無視ファイル（既定は .qwenignore。元は Gemini CLI の .geminiignore に相当）
// - 設定で指定された任意の無視ファイル（customIgnoreFilePaths）
// Config.getFileService()（config/config.ts）で 1 インスタンスが遅延生成され、
// Glob/Grep/ReadManyFiles などのツールや @ファイル参照の補完が、LLM に渡すファイルを絞り込むのに使う。
// これが無いと node_modules やビルド成果物、秘密情報ファイルまで LLM のコンテキストに入ってしまう。

// 【補足】フィルタのオプション。すべて省略可能（`?:`）で、省略時はコンストラクタで決めた既定値を使う。
// - respectGitIgnore: .gitignore を尊重するか
// - respectBrandIgnore: .qwenignore 等のブランド無視ファイルを尊重するか
// - customIgnoreFilePaths: 追加の無視ファイルのパス一覧（コンストラクタでのみ有効）
export interface FilterFilesOptions {
  respectGitIgnore?: boolean;
  respectBrandIgnore?: boolean;
  customIgnoreFilePaths?: string[];
}

// 【補足】filterFilesWithReport() の戻り値。残ったパスと、除外された件数。
export interface FilterReport {
  filteredPaths: string[];
  ignoredCount: number;
}

// 【補足】フィルタは生成時に一度だけ構築する（無視ファイルを後から編集しても、このインスタンスには反映されない【推測】）。
// combinedIgnoreFilter は「.gitignore とブランド無視ファイルを両方尊重する」最も一般的なケースを
// 1 回の判定で済ませるための合成フィルタ。
// 【補足】フィールド名 geminiIgnoreFilter は Gemini CLI 由来の名残で、実際はブランドの無視ファイル（.qwenignore）用。
export class FileDiscoveryService {
  private gitIgnoreFilter: GitIgnoreFilter | null = null;
  private geminiIgnoreFilter: IgnoreFileFilter | null = null;
  private customIgnoreFilter: IgnoreFileFilter | null = null;
  private combinedIgnoreFilter: GitIgnoreFilter | IgnoreFileFilter | null =
    null;
  private defaultFilterFileOptions: FilterFilesOptions = {
    respectGitIgnore: true,
    respectBrandIgnore: true,
    customIgnoreFilePaths: [],
  };
  private projectRoot: string;

  constructor(projectRoot: string, options?: FilterFilesOptions) {
    this.projectRoot = path.resolve(projectRoot);
    this.applyFilterFilesOptions(options);
    if (isGitRepository(this.projectRoot)) {
      this.gitIgnoreFilter = new GitIgnoreParser(this.projectRoot);
    }
    this.geminiIgnoreFilter = new IgnoreFileParser(
      this.projectRoot,
      BRAND_IGNORE_FILE_NAME,
    );
    if (this.defaultFilterFileOptions.customIgnoreFilePaths?.length) {
      this.customIgnoreFilter = new IgnoreFileParser(
        this.projectRoot,
        this.defaultFilterFileOptions.customIgnoreFilePaths,
      );
    }

    // 【補足】合成フィルタの作り方は Git リポジトリかどうかで変わる:
    // - Git リポジトリ: GitIgnoreParser（.gitignore を読む）に、ブランド＋カスタムのパターンを追加
    // - それ以外: IgnoreFileParser に、ブランド＋カスタムのパターンを直接渡す
    //   （第 3 引数 true はパターンを直接与えるモードの指定【推測】）
    if (this.gitIgnoreFilter) {
      const geminiPatterns = this.geminiIgnoreFilter.getPatterns();
      const customPatterns = this.customIgnoreFilter
        ? this.customIgnoreFilter.getPatterns()
        : [];
      // Create combined parser: .gitignore + .geminiignore + custom ignore
      // 合成パーサーを作る: .gitignore + .geminiignore（ブランド無視ファイル）+ カスタム無視ファイル
      this.combinedIgnoreFilter = new GitIgnoreParser(
        this.projectRoot,
        // customPatterns should go the last to ensure overwriting of geminiPatterns
        // カスタムのパターンが geminiPatterns を上書きできるよう、最後に置く
        // （gitignore 形式では後のルールが優先される。`!pattern` による除外の打ち消しも後勝ち）
        [...geminiPatterns, ...customPatterns],
      );
    } else {
      // Create combined parser when not git repo
      // Git リポジトリでない場合の合成パーサーを作る
      const geminiPatterns = this.geminiIgnoreFilter.getPatterns();
      const customPatterns = this.customIgnoreFilter
        ? this.customIgnoreFilter.getPatterns()
        : [];
      this.combinedIgnoreFilter = new IgnoreFileParser(
        this.projectRoot,
        [...geminiPatterns, ...customPatterns],
        true,
      );
    }
  }

  /**
   * Returns all absolute paths (files and directories) within the project root that should be ignored.
   *
   * 日本語
   * プロジェクトルート配下で無視すべきすべてのパス（ファイルとディレクトリ）を絶対パスで返す。
   * 【補足】無視されたディレクトリはそのディレクトリ自体だけを返し、中身は列挙しない。
   */
  async getIgnoredPaths(options: FilterFilesOptions = {}): Promise<string[]> {
    const ignoredPaths: string[] = [];

    /**
     * Recursively walks the directory tree to find ignored paths.
     *
     * 日本語
     * ディレクトリツリーを再帰的に辿って、無視対象のパスを探す。
     */
    const walk = async (currentDir: string) => {
      let dirEntries: fs.Dirent[];
      try {
        dirEntries = await fs.promises.readdir(currentDir, {
          withFileTypes: true,
        });
      } catch (error: unknown) {
        if (
          isNodeError(error) &&
          (error.code === 'EACCES' || error.code === 'ENOENT')
        ) {
          // Stop if the directory is inaccessible or doesn't exist
          // ディレクトリにアクセスできない（EACCES）・存在しない（ENOENT）ならそこで打ち切る（他のエラーは投げる）
          runLogger.debug(
            `Skipping directory ${currentDir} due to ${error.code}`,
          );
          return;
        }
        throw error;
      }

      // Traverse sibling directories concurrently to improve performance.
      // 性能向上のため、兄弟ディレクトリは並行して辿る。
      // 【補足】Promise.all で同じ階層の全エントリを同時に処理する。Node.js はシングルスレッドだが、
      // ファイル I/O の待ち時間を重ねられるので速くなる。結果の順序は不定になる。
      await Promise.all(
        dirEntries.map(async (entry) => {
          const fullPath = path.join(currentDir, entry.name);

          if (entry.isDirectory()) {
            // Optimization: If a directory is ignored, its contents are not traversed.
            // 最適化: 無視対象のディレクトリは中身を辿らない（例: node_modules 全体を走査せずに済む）。
            if (this.shouldIgnoreDirectory(fullPath, options)) {
              ignoredPaths.push(fullPath);
            } else {
              await walk(fullPath);
            }
          } else {
            if (this.shouldIgnoreFile(fullPath, options)) {
              ignoredPaths.push(fullPath);
            }
          }
        }),
      );
    };

    await walk(this.projectRoot);
    return ignoredPaths;
  }

  // 【補足】コンストラクタで渡されたオプションのうち、指定された項目だけを既定値に上書きする。
  private applyFilterFilesOptions(options?: FilterFilesOptions): void {
    if (!options) return;

    if (options.respectGitIgnore !== undefined) {
      this.defaultFilterFileOptions.respectGitIgnore = options.respectGitIgnore;
    }
    if (options.respectBrandIgnore !== undefined) {
      this.defaultFilterFileOptions.respectBrandIgnore =
        options.respectBrandIgnore;
    }
    if (options.customIgnoreFilePaths) {
      this.defaultFilterFileOptions.customIgnoreFilePaths =
        options.customIgnoreFilePaths;
    }
  }

  /**
   * Filters a list of file paths based on ignore rules.
   *
   * NOTE: Directory paths must include a trailing slash to be correctly identified and
   * matched against directory-specific ignore patterns (e.g., 'dist/').
   *
   * 日本語
   * 無視ルールに基づいてファイルパスの一覧を絞り込む（無視対象を取り除いた一覧を返す）。
   *
   * 注意: ディレクトリのパスは末尾にスラッシュを付けないと、ディレクトリとして識別されず、
   * ディレクトリ専用の無視パターン（例: 'dist/'）に正しくマッチしない。
   */
  filterFiles(filePaths: string[], options: FilterFilesOptions = {}): string[] {
    return filePaths.filter((filePath) => {
      // Infer directory status from the string format
      // 文字列の形（末尾の / または \）からディレクトリかどうかを推定する
      const isDir = filePath.endsWith('/') || filePath.endsWith('\\');
      return !this._shouldIgnore(filePath, isDir, options);
    });
  }

  /**
   * Filters a list of file paths based on git ignore rules and returns a report
   * with counts of ignored files.
   *
   * 日本語
   * git の無視ルールに基づいてファイルパス一覧を絞り込み、無視された件数を含むレポートを返す。
   * 【補足】実際には filterFiles() と同じく .gitignore とブランド無視ファイルの両方を使う
   * （既定値で両方 true を指定している）。
   */
  filterFilesWithReport(
    filePaths: string[],
    opts: FilterFilesOptions = {
      respectGitIgnore: true,
      respectBrandIgnore: true,
    },
  ): FilterReport {
    const filteredPaths = this.filterFiles(filePaths, opts);
    const ignoredCount = filePaths.length - filteredPaths.length;

    return {
      filteredPaths,
      ignoredCount,
    };
  }

  /**
   * Checks if a specific file should be ignored based on project ignore rules.
   *
   * 日本語
   * プロジェクトの無視ルールに基づき、指定したファイルを無視すべきか判定する。
   */
  shouldIgnoreFile(
    filePath: string,
    options: FilterFilesOptions = {},
  ): boolean {
    return this._shouldIgnore(filePath, false, options);
  }

  /**
   * Checks if a specific directory should be ignored based on project ignore rules.
   *
   * 日本語
   * プロジェクトの無視ルールに基づき、指定したディレクトリを無視すべきか判定する。
   */
  shouldIgnoreDirectory(
    dirPath: string,
    options: FilterFilesOptions = {},
  ): boolean {
    return this._shouldIgnore(dirPath, true, options);
  }

  /**
   * Internal unified check for paths.
   *
   * 日本語
   * パス判定の内部共通処理。
   *
   * 【補足】判定の流れ:
   * 1. 呼び出し時のオプションが省略されていればインスタンスの既定値を使う（分割代入の既定値構文）
   * 2. git とブランドの両方を尊重するなら合成フィルタ 1 回で判定（カスタムも含まれる）
   * 3. そうでなければ、カスタム → .gitignore（尊重する場合）→ ブランド（尊重する場合）の順に個別判定し、
   *    どれか 1 つでも無視対象なら true
   *    （カスタム無視ファイルはオプションに関係なく常に適用される）
   */
  private _shouldIgnore(
    filePath: string,
    isDirectory: boolean,
    options: FilterFilesOptions = {},
  ): boolean {
    const {
      respectGitIgnore = this.defaultFilterFileOptions.respectGitIgnore,
      respectBrandIgnore = this.defaultFilterFileOptions.respectBrandIgnore,
    } = options;

    if (respectGitIgnore && respectBrandIgnore && this.combinedIgnoreFilter) {
      return this.combinedIgnoreFilter.isIgnored(filePath, isDirectory);
    }

    if (this.customIgnoreFilter?.isIgnored(filePath, isDirectory)) {
      return true;
    }

    if (
      respectGitIgnore &&
      this.gitIgnoreFilter?.isIgnored(filePath, isDirectory)
    ) {
      return true;
    }

    if (
      respectBrandIgnore &&
      this.geminiIgnoreFilter?.isIgnored(filePath, isDirectory)
    ) {
      return true;
    }

    return false;
  }

  /**
   * Returns the list of ignore files being used (e.g. .geminiignore) excluding .gitignore.
   *
   * 日本語
   * 使用中の無視ファイル（例: .geminiignore）の一覧を、.gitignore を除いて返す。
   */
  getIgnoreFilePaths(): string[] {
    const paths: string[] = [];
    if (
      this.geminiIgnoreFilter &&
      this.defaultFilterFileOptions.respectBrandIgnore
    ) {
      paths.push(...this.geminiIgnoreFilter.getIgnoreFilePaths());
    }
    if (this.customIgnoreFilter) {
      paths.push(...this.customIgnoreFilter.getIgnoreFilePaths());
    }
    return paths;
  }

  /**
   * Returns all ignore files including .gitignore if applicable.
   *
   * 日本語
   * 該当する場合は .gitignore も含めて、すべての無視ファイルの一覧を返す。
   * 【補足】.gitignore はプロジェクトルート直下のものだけを、実在する場合に含める。
   */
  getAllIgnoreFilePaths(): string[] {
    const paths: string[] = [];
    if (
      this.gitIgnoreFilter &&
      this.defaultFilterFileOptions.respectGitIgnore
    ) {
      const gitIgnorePath = path.join(this.projectRoot, '.gitignore');
      if (fs.existsSync(gitIgnorePath)) {
        paths.push(gitIgnorePath);
      }
    }
    return paths.concat(this.getIgnoreFilePaths());
  }
}

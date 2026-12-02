/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GitIgnoreFilter } from '../utils/gitIgnoreParser.js';
import type { QwenIgnoreFilter } from '../utils/qwenIgnoreParser.js';
import { GitIgnoreParser } from '../utils/gitIgnoreParser.js';
import {
  formatQwenIgnoreFileNames,
  QwenIgnoreParser,
} from '../utils/qwenIgnoreParser.js';
import { isGitRepository } from '../utils/gitUtils.js';
import * as path from 'node:path';

// 【補足】このファイルの役割: プロジェクト内のファイルパスが「無視すべきファイル」かどうかを判定するサービス。
// .gitignore（Git リポジトリの場合のみ）と .qwenignore 等の Qwen/エージェント用無視ファイルの
// 2 系統のルールを扱う。Config（packages/core/src/config/config.ts の getFileService()）が
// 1 インスタンスを保持し、glob/grep/ls/read_many_files 等のツール、@ 補完、
// packages/core/src/tools/glob-search-worker.ts などがこれを使って結果を絞り込む。
// 実際のパターン解析は utils/gitIgnoreParser.ts と utils/qwenIgnoreParser.ts に委譲している。

// 【補足】どの無視ルールを尊重するかのオプション。どちらも省略可能（`?`）なプロパティ。
export interface FilterFilesOptions {
  respectGitIgnore?: boolean;
  respectQwenIgnore?: boolean;
}

// 【補足】filterFilesWithReport() の戻り値。残ったパスと、各ルールで除外された件数。
export interface FilterReport {
  filteredPaths: string[];
  gitIgnoredCount: number;
  qwenIgnoredCount: number;
}

export class FileDiscoveryService {
  private gitIgnoreFilter: GitIgnoreFilter | null = null;
  private qwenIgnoreFilter: QwenIgnoreFilter | null = null;
  private projectRoot: string;

  // 【補足】`private readonly customIgnoreFiles` のようにコンストラクタ引数に修飾子を付けると、
  // 同名のフィールド宣言と代入を自動で行う（TypeScript のパラメータプロパティ。Java にはない省略記法）。
  // Git リポジトリでなければ gitIgnoreFilter は null のままで、git 無視判定は常に false になる。
  // customIgnoreFiles は設定で追加指定された無視ファイル名（未指定なら既定の名前群）。
  constructor(
    projectRoot: string,
    private readonly customIgnoreFiles?: string[],
  ) {
    this.projectRoot = path.resolve(projectRoot);
    if (isGitRepository(this.projectRoot)) {
      this.gitIgnoreFilter = new GitIgnoreParser(this.projectRoot);
    }
    this.qwenIgnoreFilter = new QwenIgnoreParser(
      this.projectRoot,
      customIgnoreFiles,
    );
  }

  /**
   * Filters a list of file paths based on git and AI ignore rules.
   *
   * 日本語
   * git と AI 用の無視ルールに基づいてファイルパスのリストを絞り込む。
   * 【補足】options を丸ごと省略した場合は両方とも尊重する。オブジェクトを渡した場合、
   * 省略したキーは undefined（= 尊重しない）扱いになる点が shouldIgnoreFile() と異なる。
   */
  filterFiles(
    filePaths: string[],
    options: FilterFilesOptions = {
      respectGitIgnore: true,
      respectQwenIgnore: true,
    },
  ): string[] {
    return filePaths.filter((filePath) => {
      if (options.respectGitIgnore && this.shouldGitIgnoreFile(filePath)) {
        return false;
      }
      if (options.respectQwenIgnore && this.shouldQwenIgnoreFile(filePath)) {
        return false;
      }
      return true;
    });
  }

  /**
   * Filters a list of file paths based on git ignore rules and returns a report
   * with counts of ignored files.
   *
   * 日本語
   * git の無視ルールに基づいてファイルパスのリストを絞り込み、無視されたファイル数を含む
   * レポートを返す。
   * 【補足】実際には git だけでなく Qwen 用無視ルールも適用し、それぞれの除外件数を別々に数える。
   * 両方に該当するファイルは先に判定される git 側でカウントされる。
   */
  filterFilesWithReport(
    filePaths: string[],
    opts: FilterFilesOptions = {
      respectGitIgnore: true,
      respectQwenIgnore: true,
    },
  ): FilterReport {
    const filteredPaths: string[] = [];
    let gitIgnoredCount = 0;
    let qwenIgnoredCount = 0;

    for (const filePath of filePaths) {
      if (opts.respectGitIgnore && this.shouldGitIgnoreFile(filePath)) {
        gitIgnoredCount++;
        continue;
      }

      if (opts.respectQwenIgnore && this.shouldQwenIgnoreFile(filePath)) {
        qwenIgnoredCount++;
        continue;
      }

      filteredPaths.push(filePath);
    }

    return {
      filteredPaths,
      gitIgnoredCount,
      qwenIgnoredCount,
    };
  }

  /**
   * Checks if a single file should be git-ignored
   *
   * 日本語
   * 単一ファイルが git の無視対象かどうかを確認する。
   */
  shouldGitIgnoreFile(filePath: string): boolean {
    if (this.gitIgnoreFilter) {
      return this.gitIgnoreFilter.isIgnored(filePath);
    }
    return false;
  }

  /**
   * Checks if a single file should be ignored by Qwen/agent ignore files.
   *
   * 日本語
   * 単一ファイルが Qwen/エージェント用の無視ファイルによって無視されるべきかどうかを確認する。
   */
  shouldQwenIgnoreFile(filePath: string): boolean {
    if (this.qwenIgnoreFilter) {
      return this.qwenIgnoreFilter.isIgnored(filePath);
    }
    return false;
  }

  /**
   * Unified method to check if a file should be ignored based on filtering options.
   *
   * Convention: append a trailing `/` to `filePath` to signal that the path
   * refers to a directory. This allows directory-only ignore patterns (e.g.
   * `node_modules/`) to match correctly during traversal pruning. Both the
   * GitIgnoreParser and QwenIgnoreParser preserve the trailing slash through
   * their internal path normalization.
   *
   * 日本語
   * フィルタリングオプションに基づいてファイルを無視すべきかを判定する統一メソッド。
   *
   * 規約: パスがディレクトリを指すことを示すには `filePath` の末尾に `/` を付ける。
   * これにより、ディレクトリ専用の無視パターン（例: `node_modules/`）が走査の枝刈り
   * （traversal pruning）時に正しくマッチする。GitIgnoreParser と QwenIgnoreParser は
   * どちらも内部のパス正規化で末尾スラッシュを保持する。
   */
  shouldIgnoreFile(
    filePath: string,
    options: FilterFilesOptions = {},
  ): boolean {
    // 【補足】分割代入（destructuring）とデフォルト値。キーを省略すると true（尊重する）になる。
    const {
      respectGitIgnore = true,
      respectQwenIgnore: respectQwenIgnore = true,
    } = options;

    if (respectGitIgnore && this.shouldGitIgnoreFile(filePath)) {
      return true;
    }
    if (respectQwenIgnore && this.shouldQwenIgnoreFile(filePath)) {
      return true;
    }
    return false;
  }

  /**
   * Returns loaded patterns from Qwen/agent ignore files.
   *
   * 日本語
   * Qwen/エージェント用の無視ファイルから読み込んだパターンを返す。
   */
  getQwenIgnorePatterns(): string[] {
    return this.qwenIgnoreFilter?.getPatterns() ?? [];
  }

  // 【補足】あるパスを無視させている無視ファイル名を表示用に返す。特定できなければ
  // 設定されている無視ファイル名の一覧表示（getQwenIgnoreFileNamesDisplay()）にフォールバックする。
  // ユーザー向けメッセージ（「〇〇 により無視されました」等）で使う想定【推測】。
  getQwenIgnoreFileDisplayForPath(filePath: string): string {
    return (
      this.qwenIgnoreFilter?.getIgnoreFileNameForPath(filePath) ??
      this.getQwenIgnoreFileNamesDisplay()
    );
  }

  getQwenIgnoreFileNamesDisplay(): string {
    return formatQwenIgnoreFileNames(this.customIgnoreFiles);
  }
}

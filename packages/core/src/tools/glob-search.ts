/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: Glob ツールの「1 ディレクトリ分の検索」本体 searchGlobDirectory() を提供する。
// glob ライブラリの globStream でパターンに一致するファイルを走査し、
//  - .gitignore / .qwenignore による除外（走査中の枝刈り + 結果の後フィルタ）
//  - containmentRoot（封じ込めルート）外への脱出の防止（`..` やシンボリックリンク経由）
//  - entryLimit 件での打ち切り
// を行う。呼び出し元: packages/core/src/tools/glob.ts の GlobToolInvocation.globInDirectory()（同一スレッド実行時）と
// packages/core/src/tools/glob-search-worker.ts（ワーカースレッド実行時）。

import fs from 'node:fs';
import path from 'node:path';
import { globStream, escape } from 'glob';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { FileFilteringOptions } from '../utils/file-filtering-options.js';
import { getErrorMessage } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isPathWithinRoot } from '../utils/workspaceContext.js';

const debugLogger = createDebugLogger('GLOB');

// Subset of 'Path' interface provided by 'glob' that we can implement for testing
// 'glob' が提供する 'Path' インターフェースのうち、テスト用に自前実装できるサブセット。
export interface GlobPath {
  fullpath(): string;
  mtimeMs?: number;
}

// 【補足】1 ディレクトリ分の検索条件。ワーカーに workerData として渡すため、関数を含まない
// 構造化複製（structured clone）可能な値だけで構成されている。
//  - searchDir: 検索開始ディレクトリ / pattern: glob パターン / entryLimit: 収集上限件数
//  - projectRoot: ignore ルールの基準となるプロジェクトルート
//  - containmentRoot: 指定時はこの外の実体を一切走査・報告しない（Managed Session 用）
export interface GlobDirectorySearch {
  searchDir: string;
  pattern: string;
  entryLimit: number;
  projectRoot: string;
  fileFilteringOptions: FileFilteringOptions;
  containmentRoot?: string;
}

// 【補足】ワーカーからメインスレッドへ返す結果。Path オブジェクトの代わりにパス文字列と mtime を持つ。
export interface GlobDirectoryReply {
  entries: Array<{ path: string; mtimeMs?: number }>;
  hitLimit: boolean;
}

// 【補足】戻り値: entries は一致したファイル（GlobPath）、hitLimit は entryLimit に達して途中で打ち切ったかどうか。
// signal（AbortSignal）は globStream に渡され、ツール呼び出しのキャンセル時に走査を中断する。
export async function searchGlobDirectory(
  options: GlobDirectorySearch,
  fileService: FileDiscoveryService,
  signal: AbortSignal,
): Promise<{ entries: GlobPath[]; hitLimit: boolean }> {
  const {
    searchDir: requestedSearchDir,
    pattern,
    entryLimit,
    projectRoot: requestedProjectRoot,
    fileFilteringOptions,
    containmentRoot,
  } = options;
  // 【補足】realpath の結果をメモ化するキャッシュ。解決できないパス（存在しない等）は null を記録して
  // 再試行しない。Map<string, string | null> のように値にユニオン型を使える点が Java の Map と異なる。
  const realpaths = new Map<string, string | null>();
  const realpathOf = (target: string): string | null => {
    let real = realpaths.get(target);
    if (real === undefined) {
      try {
        real = fs.realpathSync(target);
      } catch {
        real = null;
      }
      realpaths.set(target, real);
    }
    return real;
  };
  // 【補足】containmentRoot が無い（通常の CLI）場合 root は undefined となり、以降の封じ込め判定はすべて素通りになる。
  const root =
    containmentRoot === undefined
      ? undefined
      : (realpathOf(containmentRoot) ?? containmentRoot);
  // Start below the real directory: `follow: false` cannot recursively walk
  // a search root that is itself a symlink. Keep the caller's output spelling.
  // 実ディレクトリの下から走査を開始する: `follow: false` では、検索ルート自体がシンボリックリンクだと
  // 再帰的に辿れないため。出力時のパス表記は呼び出し元が渡したものを保つ（後段で書き戻す）。
  const searchDir =
    root === undefined
      ? requestedSearchDir
      : (realpathOf(requestedSearchDir) ?? requestedSearchDir);
  const projectRoot =
    root === undefined
      ? requestedProjectRoot
      : (realpathOf(requestedProjectRoot) ?? requestedProjectRoot);
  // 【補足】パターンそのものが実在するファイル名（例: `[id].tsx` のように glob の特殊文字を含む名前）なら、
  // escape() で特殊文字をエスケープしてリテラルとして一致させる。
  let effectivePattern = pattern;
  const fullPath = path.join(searchDir, effectivePattern);
  if (fs.existsSync(fullPath)) {
    effectivePattern = escape(effectivePattern);
  }

  // Prune ignored directories DURING traversal (glob's `childrenIgnored`)
  // rather than only post-filtering the results. Delegating to
  // FileDiscoveryService reuses the real .gitignore/.qwenignore semantics
  // (anchoring, negation/re-inclusion, nested ignore files) — a hand-rolled
  // gitignore→glob pattern conversion cannot reproduce these correctly.
  //
  // 日本語
  // 無視対象のディレクトリは、結果を後からフィルタするだけでなく、走査中（glob の `childrenIgnored`）に枝刈りする。
  // FileDiscoveryService に委譲することで、本物の .gitignore/.qwenignore の意味論
  // （アンカー、否定/再包含、ネストした ignore ファイル）を再利用できる。
  // gitignore を glob パターンに手書きで変換する方法では、これらを正しく再現できない。
  const isTraversalIgnored = (entry: {
    fullpath(): string;
    isDirectory(): boolean;
  }): boolean => {
    try {
      const relativePath = path.relative(projectRoot, entry.fullpath());
      // Never prune paths outside the project root (e.g. an external search
      // dir); ignore rules are only defined relative to the root.
      // プロジェクトルート外のパス（例: 外部の検索ディレクトリ）は決して枝刈りしない。
      // ignore ルールはルートからの相対パスに対してのみ定義されているため。
      if (!relativePath || !isPathWithinRoot(entry.fullpath(), projectRoot)) {
        return false;
      }
      // Append trailing '/' for directories so the ignore library matches
      // directory-only patterns like `node_modules/`.
      // ディレクトリには末尾に '/' を付け、`node_modules/` のようなディレクトリ専用パターンに一致させる。
      const ignorePath = entry.isDirectory()
        ? relativePath + '/'
        : relativePath;
      return fileService.shouldIgnoreFile(ignorePath, fileFilteringOptions);
    } catch (error) {
      // Fail open: if an ignore check throws, don't prune. The post-filter
      // below is the source of truth, so a missed prune only costs a little
      // extra traversal, whereas a false prune would hide real matches and
      // be indistinguishable from a legitimately empty result.
      // フェイルオープン（fail open）: ignore 判定が例外を投げたら枝刈りしない。下の後フィルタが
      // 正しさの基準なので、枝刈りし損ねても少し余計に走査するだけで済む。逆に誤って枝刈りすると
      // 実在する一致が隠れ、本当に空の結果と区別できなくなる。
      debugLogger.debug(
        `traversal ignore check failed for ${entry.fullpath()}: ${getErrorMessage(error)}`,
      );
      return false;
    }
  };

  // Containment is judged per walked entry, not on the pattern: `..`,
  // `[.][.]`, `\.\.` and brace alternatives all resolve to an entry whose
  // lexical path leaves the root, and a file reached through a symlinked
  // directory has a parent whose realpath does. Pruning both keeps an
  // outside entry from being walked, reported or counted.
  //
  // 日本語
  // 封じ込め（containment）はパターンではなく、走査した各エントリ単位で判定する。`..`、`[.][.]`、`\.\.`、
  // ブレース展開の候補などはいずれも、字面上のパスがルートの外に出るエントリに解決される。また
  // シンボリックリンクされたディレクトリ経由で到達したファイルは、親の realpath がルートの外になる。
  // この両方を枝刈りすることで、外部のエントリが走査・報告・件数計上されるのを防ぐ。
  // 【補足】引数 self: true なら「これから入るディレクトリ自身」を判定（childrenIgnored 用）、
  // false なら「列挙されたエントリ」を親ディレクトリの realpath で判定（ignored 用）。戻り値 true＝ルート外なので除外。
  const escapesRoot = (full: string, self: boolean): boolean => {
    if (root === undefined) return false;
    if (!isPathWithinRoot(full, root)) return true;
    // Judge a listed entry by its parent's realpath, so a merely listed
    // outward symlink (a venv's `bin/python`) stays visible; judge a
    // directory about to be entered by its own.
    // 列挙されたエントリは親の realpath で判定する。これにより、単に列挙されるだけの外向きシンボリックリンク
    // （venv の `bin/python` など）は表示されたままになる。これから入るディレクトリは自身の realpath で判定する。
    const real = self
      ? realpathOf(full)
      : (() => {
          const parent = realpathOf(path.dirname(full));
          return parent === null
            ? null
            : path.join(parent, path.basename(full));
        })();
    return real === null || !isPathWithinRoot(real, root);
  };

  // 【補足】結果の後フィルタ（正しさの基準）。FileDiscoveryService.filterFiles で ignore 対象を最終的に除く。
  const isAllowedByFileFilters = (entry: GlobPath): boolean => {
    const relativePath = path.relative(projectRoot, entry.fullpath());
    return (
      fileService.filterFiles([relativePath], fileFilteringOptions).length > 0
    );
  };

  // 【補足】globStream のオプション: withFileTypes で Path オブジェクトを返し、nodir でファイルのみ、
  // stat で mtime を取得、nocase で大文字小文字を無視、dot で隠しファイルも対象、follow: false で
  // シンボリックリンクのディレクトリを辿らない。ignore.ignored はエントリ単位の除外、
  // ignore.childrenIgnored はそのディレクトリ配下へ降りない（枝刈り）判定。
  const stream = globStream(effectivePattern, {
    cwd: searchDir,
    withFileTypes: true,
    nodir: true,
    stat: true,
    nocase: true,
    dot: true,
    follow: false,
    signal,
    ignore: {
      ignored: (entry) =>
        escapesRoot(entry.fullpath(), false) || isTraversalIgnored(entry),
      childrenIgnored: (entry) =>
        escapesRoot(entry.fullpath(), true) || isTraversalIgnored(entry),
    },
  }) as AsyncIterable<GlobPath> & { destroy?: () => void };

  const entries: GlobPath[] = [];
  let hitLimit = false;
  // 【補足】`for await ... of` は非同期イテラブル（AsyncIterable）を 1 件ずつ await しながら回す構文。
  // 上限を超える 1 件目が来た時点で hitLimit を立てて打ち切る（＝上限ちょうどでは打ち切り扱いにならない）。
  for await (const entry of stream) {
    if (!isAllowedByFileFilters(entry)) {
      continue;
    }
    if (entries.length >= entryLimit) {
      hitLimit = true;
      break;
    }
    let outputBase = requestedSearchDir;
    let canonicalBase = searchDir;
    // A climbing hit must be anchored at the Session root: a link's lexical
    // depth need not match the depth of the directory it points to.
    // ルートの外へ登る（climbing）ヒットは Session ルートを基準にする必要がある: リンクの字面上の深さは、
    // リンク先ディレクトリの深さと一致するとは限らないため。
    if (
      root !== undefined &&
      containmentRoot !== undefined &&
      !isPathWithinRoot(entry.fullpath(), searchDir)
    ) {
      outputBase = containmentRoot;
      canonicalBase = root;
    }
    // 【補足】走査は正規化済みパス（searchDir）で行ったので、表記が異なる場合は呼び出し元の表記
    // （outputBase）に付け替えたパスを返す。
    entries.push(
      searchDir === requestedSearchDir
        ? entry
        : {
            fullpath: () =>
              path.join(
                outputBase,
                path.relative(canonicalBase, entry.fullpath()),
              ),
            mtimeMs: entry.mtimeMs,
          },
    );
  }
  // 【補足】途中で break した場合はストリームを明示的に破棄し、残りの走査を止める。
  if (hitLimit) {
    stream.destroy?.();
  }

  return { entries, hitLimit };
}

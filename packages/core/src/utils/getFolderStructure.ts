/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import { getErrorMessage, isNodeError } from './errors.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { FileFilteringOptions } from './file-filtering-options.js';
import { DEFAULT_FILE_FILTERING_OPTIONS } from './file-filtering-options.js';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: ディレクトリ構造を `tree` コマンド風のテキスト（├─── / └───）に整形する。
// 主な用途は LLM に渡すコンテキストで、表示項目数を maxItems に制限してトークン消費を抑える。
// 呼び出し元:
// - packages/core/src/core/environmentContext.ts: セッション開始時の環境情報（作業ディレクトリの構造）に埋め込む
// - packages/core/src/tools/readManyFiles.ts: ディレクトリ指定時に構造を示す
// 処理は 2 段階: (1) readFullStructure() で幅優先探索（BFS）しながら件数上限まで読み取り、
// (2) formatStructure() で再帰的にテキスト化する。

const debugLogger = createDebugLogger('FOLDER_STRUCTURE');

// 【補足】既定の最大表示件数（ファイル＋フォルダの合計）、切り詰め表示の記号、既定で中身を展開しないフォルダ名。
const MAX_ITEMS = 20;
const TRUNCATION_INDICATOR = '...';
const DEFAULT_IGNORED_FOLDERS = new Set(['node_modules', '.git', 'dist']);

// --- Interfaces ---
// （インターフェース定義）

/** Options for customizing folder structure retrieval. （フォルダ構造取得をカスタマイズするためのオプション） */
interface FolderStructureOptions {
  /** Maximum number of files and folders combined to display. Defaults to 20. （表示するファイルとフォルダの合計最大数。既定は 20） */
  maxItems?: number;
  /** Set of folder names to ignore completely. Case-sensitive. （完全に無視するフォルダ名の集合。大文字小文字を区別する） */
  ignoredFolders?: Set<string>;
  /** Optional regex to filter included files by name. （含めるファイルを名前で絞り込む任意の正規表現） */
  fileIncludePattern?: RegExp;
  /** For filtering files. （ファイルのフィルタリング用） */
  fileService?: FileDiscoveryService;
  /** File filtering ignore options. （ファイルフィルタリングの除外オプション） */
  fileFilteringOptions?: FileFilteringOptions;
}
// Define a type for the merged options where fileIncludePattern remains optional
// fileIncludePattern を任意のまま残した、既定値マージ後のオプション型を定義する
// 【補足】Omit<T, K> で指定プロパティを除き、Required<T> で残りを必須化し、`&`（交差型）で任意プロパティを付け足している。
// つまり maxItems / ignoredFolders / fileFilteringOptions は必ず値を持つ（getFolderStructure() で既定値を埋める）。
type MergedFolderStructureOptions = Required<
  Omit<FolderStructureOptions, 'fileIncludePattern' | 'fileService'>
> & {
  fileIncludePattern?: RegExp;
  fileService?: FileDiscoveryService;
  fileFilteringOptions?: FileFilteringOptions;
};

// 【補足】【注意: 実装との差異】"unfiltered" とあるが、実際には maxItems による切り詰めや除外ファイルの
// フィルタリングを適用した後の情報が入る。
/** Represents the full, unfiltered information about a folder and its contents. （フォルダとその内容の、フィルタ前の完全な情報を表す） */
interface FullFolderInfo {
  name: string;
  path: string;
  files: string[];
  subFolders: FullFolderInfo[];
  totalChildren: number; // Number of files and subfolders included from this folder during BFS scan （BFS 走査中にこのフォルダから取り込んだファイルとサブフォルダの数）
  totalFiles: number; // Number of files included from this folder during BFS scan （BFS 走査中にこのフォルダから取り込んだファイル数）
  isIgnored?: boolean; // Flag to easily identify ignored folders later （無視フォルダを後で簡単に識別するためのフラグ）
  hasMoreFiles?: boolean; // Indicates if files were truncated for this specific folder （このフォルダのファイル一覧が切り詰められたかを示す）
  // True when this folder's subfolders were truncated, OR when the item budget
  // ran out before the folder was read at all. Both render as a trailing `...`,
  // which is the point: an unread folder must not be indistinguishable from one
  // that was read and found empty. Any new consumer has to cover the second
  // case too — gating on `subFolders.length > 0` drops it silently.
  //
  // 日本語
  // このフォルダのサブフォルダが切り詰められた場合、または項目数の予算がこのフォルダを読む前に
  // 尽きた場合に true になる。どちらも末尾の `...` として表示され、それこそが狙いである:
  // 未読のフォルダを「読んだ結果空だった」フォルダと区別できなくなってはならない。新しい利用側は
  // 2 つ目のケースも扱う必要がある——`subFolders.length > 0` を条件にすると、そのケースが黙って落ちる。
  hasMoreSubfolders?: boolean;
}

// --- Interfaces ---
// （インターフェース定義ここまで）

// --- Helper Functions ---
// （ヘルパー関数）

// 【補足】rootPath から幅優先探索（BFS）でディレクトリを読み、FullFolderInfo のツリーを構築する。
// - 件数カウンタ currentItemCount がツリー全体で共有されるため、浅い階層のフォルダが優先的に表示される
//   （BFS なので、深いフォルダより先に上位階層の兄弟が予算を使う）。
// - 各フォルダでは「ファイルを先に、次にサブフォルダ」の順に取り込み、名前順にソートして結果を安定させる。
// - ルートが存在しない（ENOENT）ときだけ null を返す。サブディレクトリの EACCES/ENOENT はスキップし、
//   それ以外のエラーは上位（getFolderStructure の catch）へ投げる。
// fs.readdir は Promise を返す非同期 API なので、ループ内で 1 ディレクトリずつ await する（並列読み込みはしない）。
async function readFullStructure(
  rootPath: string,
  options: MergedFolderStructureOptions,
): Promise<FullFolderInfo | null> {
  const rootName = path.basename(rootPath);
  const rootNode: FullFolderInfo = {
    name: rootName,
    path: rootPath,
    files: [],
    subFolders: [],
    totalChildren: 0,
    totalFiles: 0,
  };

  const queue: Array<{ folderInfo: FullFolderInfo; currentPath: string }> = [
    { folderInfo: rootNode, currentPath: rootPath },
  ];
  let currentItemCount = 0;
  // Count the root node itself as one item if we are not just listing its content
  // 単に中身を列挙するだけでない場合は、ルートノード自体も 1 項目として数える
  // 【注意: 実装との差異】このコメントに対応するコードは無く、ルートノードは件数に数えられていない。

  const processedPaths = new Set<string>(); // To avoid processing same path if symlinks create loops （シンボリックリンクがループを作る場合に同じパスを二重処理しないため）
  // 【補足】【注意: 実装との差異】readdir の withFileTypes で得た Dirent はシンボリックリンクを辿らないため、
  // リンク先ディレクトリは isDirectory() が false になりそもそもキューに入らない。また判定は解決前のパス文字列で行うので、
  // 実際にはこの Set がループ防止として働く場面はほぼ無い【推測】。

  // 【補足】queue.shift() は先頭要素を取り出す（FIFO = 幅優先）。末尾の `!` は「undefined ではない」と
  // コンパイラに伝える非 null アサーション（while 条件で要素があることを確認済み）。
  while (queue.length > 0) {
    const { folderInfo, currentPath } = queue.shift()!;

    if (processedPaths.has(currentPath)) {
      continue;
    }
    processedPaths.add(currentPath);

    if (currentItemCount >= options.maxItems) {
      // The budget ran out before this folder's own contents could be read.
      // It was already added to its parent, so without a marker it renders as
      // a bare leaf and reads as an empty directory. The parent's
      // hasMoreSubfolders flag says nothing about it either -- that flag means
      // "I could not add every subfolder", and this one was added.
      //
      // Only one flag is set: formatStructure emits an indicator per flag, and
      // hasMoreSubfolders alone produces the single trailing `...` that says
      // the contents are unexplored, whether they are files or folders.
      //
      // 日本語
      // このフォルダ自身の中身を読む前に予算が尽きた。このフォルダはすでに親に追加されているので、
      // 目印が無いと単なる葉（リーフ）として表示され、空のディレクトリに見えてしまう。親の
      // hasMoreSubfolders フラグもこのフォルダについては何も語らない――そのフラグは
      // 「すべてのサブフォルダを追加できなかった」という意味であり、このフォルダは追加済みだからである。
      //
      // 立てるフラグは 1 つだけにする: formatStructure はフラグごとに目印を出力するため、
      // hasMoreSubfolders だけを立てれば末尾に `...` が 1 つだけ出て、中身がファイルかフォルダかに関係なく
      // 「未探索」であることを示せる。
      folderInfo.hasMoreSubfolders = true;
      continue;
    }

    let entries: Dirent[];
    try {
      const rawEntries = await fs.readdir(currentPath, { withFileTypes: true });
      // Sort entries alphabetically by name for consistent processing order
      // 処理順を一定にするため、エントリを名前のアルファベット順にソートする
      entries = rawEntries.sort((a, b) => a.name.localeCompare(b.name));
    } catch (error: unknown) {
      if (
        isNodeError(error) &&
        (error.code === 'EACCES' || error.code === 'ENOENT')
      ) {
        debugLogger.warn(
          `Warning: Could not read directory ${currentPath}: ${error.message}`,
        );
        if (currentPath === rootPath && error.code === 'ENOENT') {
          return null; // Root directory itself not found （ルートディレクトリ自体が見つからない）
        }
        // For other EACCES/ENOENT on subdirectories, just skip them.
        // サブディレクトリでのそれ以外の EACCES/ENOENT は、単にスキップする。
        // 【補足】ルートの EACCES もここに来るため、その場合は中身が空のルートとして結果が返る。
        continue;
      }
      throw error;
    }

    const filesInCurrentDir: string[] = [];
    const subFoldersInCurrentDir: FullFolderInfo[] = [];

    // Process files first in the current directory
    // まず現在のディレクトリのファイルを処理する
    // 【補足】fileService があれば .gitignore / .qwenignore の設定に従って除外し、fileIncludePattern があれば
    // 名前が一致するファイルだけを取り込む。除外・不一致のファイルは件数に数えない。
    for (const entry of entries) {
      if (entry.isFile()) {
        if (currentItemCount >= options.maxItems) {
          folderInfo.hasMoreFiles = true;
          break;
        }
        const fileName = entry.name;
        const filePath = path.join(currentPath, fileName);
        if (options.fileService) {
          const shouldIgnore =
            (options.fileFilteringOptions.respectGitIgnore &&
              options.fileService.shouldGitIgnoreFile(filePath)) ||
            (options.fileFilteringOptions.respectQwenIgnore &&
              options.fileService.shouldQwenIgnoreFile(filePath));
          if (shouldIgnore) {
            continue;
          }
        }
        if (
          !options.fileIncludePattern ||
          options.fileIncludePattern.test(fileName)
        ) {
          filesInCurrentDir.push(fileName);
          currentItemCount++;
          folderInfo.totalFiles++;
          folderInfo.totalChildren++;
        }
      }
    }
    folderInfo.files = filesInCurrentDir;

    // Then process directories and queue them
    // 次にディレクトリを処理し、キューに積む
    for (const entry of entries) {
      if (entry.isDirectory()) {
        // Check if adding this directory ITSELF would meet or exceed maxItems
        // (currentItemCount refers to items *already* added before this one)
        // このディレクトリ「自体」を追加すると maxItems に達する／超えるかを確認する
        // （currentItemCount はこのディレクトリより前に「すでに」追加された項目数を指す）
        if (currentItemCount >= options.maxItems) {
          folderInfo.hasMoreSubfolders = true;
          break; // Already at limit, cannot add this folder or any more （すでに上限なので、このフォルダもそれ以降も追加できない）
        }
        // If adding THIS folder makes us hit the limit exactly, and it might have children,
        // it's better to show '...' for the parent, unless this is the very last item slot.
        // This logic is tricky. Let's try a simpler: if we can't add this item, mark and break.
        //
        // 日本語
        // 「この」フォルダを追加すると上限ちょうどに達し、かつ子を持つ可能性がある場合は、
        // 最後の 1 枠でない限り、親に '...' を表示する方が良い。
        // このロジックはややこしい。より単純な方法を試す: この項目を追加できないなら、印を付けて抜ける。
        // 【補足】実際の実装は「単純な方法」の方（上の if）だけで、上限ちょうどに達したフォルダは
        // 次に BFS で取り出されたときに予算切れとして hasMoreSubfolders が立つ（ループ先頭の分岐）。

        const subFolderName = entry.name;
        const subFolderPath = path.join(currentPath, subFolderName);

        let isIgnored = false;
        if (options.fileService) {
          isIgnored =
            (options.fileFilteringOptions.respectGitIgnore &&
              options.fileService.shouldGitIgnoreFile(subFolderPath)) ||
            (options.fileFilteringOptions.respectQwenIgnore &&
              options.fileService.shouldQwenIgnoreFile(subFolderPath));
        }

        // 【補足】無視対象のフォルダ（node_modules 等や ignore ファイルで除外されたもの）は、
        // 中身を読まずに「名前/...」として 1 項目だけ表示する（存在は LLM に伝えるが中身は展開しない）。
        if (options.ignoredFolders.has(subFolderName) || isIgnored) {
          const ignoredSubFolder: FullFolderInfo = {
            name: subFolderName,
            path: subFolderPath,
            files: [],
            subFolders: [],
            totalChildren: 0,
            totalFiles: 0,
            isIgnored: true,
          };
          subFoldersInCurrentDir.push(ignoredSubFolder);
          currentItemCount++; // Count the ignored folder itself （無視フォルダ自体も 1 項目として数える）
          folderInfo.totalChildren++; // Also counts towards parent's children （親の子の数にも加算する）
          continue;
        }

        const subFolderNode: FullFolderInfo = {
          name: subFolderName,
          path: subFolderPath,
          files: [],
          subFolders: [],
          totalChildren: 0,
          totalFiles: 0,
        };
        subFoldersInCurrentDir.push(subFolderNode);
        currentItemCount++;
        folderInfo.totalChildren++; // Counts towards parent's children （親の子の数に加算する）

        // Add to queue for processing its children later
        // 子の処理を後で行うため、キューに追加する
        queue.push({ folderInfo: subFolderNode, currentPath: subFolderPath });
      }
    }
    folderInfo.subFolders = subFoldersInCurrentDir;
  }

  return rootNode;
}

/**
 * Formats a folder structure tree node into indented text lines.
 *
 * 日本語
 * フォルダ構造ツリーのノードを、インデント付きのテキスト行に整形する。
 * 【補足】出力例（maxItems 超過時）:
 *   ├───package.json
 *   ├───src/
 *   │   ├───index.ts
 *   │   └───...
 *   └───node_modules/...
 * 各ノードでは「ファイル → ファイルの切り詰め印 → サブフォルダ（再帰）→ サブフォルダの切り詰め印」の順に出力する。
 * 最後の兄弟には └───、それ以外には ├─── を付け、子のインデントは親が最後の兄弟なら空白、そうでなければ │ を引き継ぐ。
 * @param node The current node in the reduced structure. （縮小済み構造における現在のノード）
 * @param currentIndent The current indentation string. （現在のインデント文字列）
 * @param isLastChildOfParent Sibling indicator. （兄弟の中で最後かどうか）
 * @param isProcessingRootNode Whether this is the root node of the structure. （構造のルートノードかどうか）
 * @param builder Array to build the string lines. （出力行を蓄積する配列。この関数が破壊的に push する）
 */
function formatStructure(
  node: FullFolderInfo,
  currentIndent: string,
  isLastChildOfParent: boolean,
  isProcessingRootNode: boolean,
  builder: string[],
): void {
  const connector = isLastChildOfParent ? '└───' : '├───';

  // The root node of the structure (the one passed initially to getFolderStructure)
  // is not printed with a connector line itself, only its name as a header.
  // Its children are printed relative to that conceptual root.
  // Ignored root nodes ARE printed with a connector.
  //
  // 日本語
  // 構造のルートノード（最初に getFolderStructure に渡されたもの）は、それ自体を接続線付きでは出力せず、
  // 名前だけをヘッダーとして出す。子はその概念上のルートからの相対で出力される。
  // 無視対象のルートノードは接続線付きで出力される。
  // 【補足】ルートの名前ヘッダーは getFolderStructure() 側で resolvedPath として出力している。
  if (!isProcessingRootNode || node.isIgnored) {
    builder.push(
      `${currentIndent}${connector}${node.name}${path.sep}${node.isIgnored ? TRUNCATION_INDICATOR : ''}`,
    );
  }

  // Determine the indent for the children of *this* node.
  // If *this* node was the root of the whole structure, its children start with no indent before their connectors.
  // Otherwise, children's indent extends from the current node's indent.
  //
  // 日本語
  // 「この」ノードの子に使うインデントを決める。
  // 「この」ノードが構造全体のルートなら、子は接続線の前にインデントを持たない。
  // そうでなければ、子のインデントは現在のノードのインデントを延長したものになる。
  const indentForChildren = isProcessingRootNode
    ? ''
    : currentIndent + (isLastChildOfParent ? '    ' : '│   ');

  // Render files of the current node
  // 現在のノードのファイルを出力する
  const fileCount = node.files.length;
  for (let i = 0; i < fileCount; i++) {
    const isLastFileAmongSiblings =
      i === fileCount - 1 &&
      node.subFolders.length === 0 &&
      !node.hasMoreSubfolders;
    const fileConnector = isLastFileAmongSiblings ? '└───' : '├───';
    builder.push(`${indentForChildren}${fileConnector}${node.files[i]}`);
  }
  if (node.hasMoreFiles) {
    const isLastIndicatorAmongSiblings =
      node.subFolders.length === 0 && !node.hasMoreSubfolders;
    const fileConnector = isLastIndicatorAmongSiblings ? '└───' : '├───';
    builder.push(`${indentForChildren}${fileConnector}${TRUNCATION_INDICATOR}`);
  }

  // Render subfolders of the current node
  // 現在のノードのサブフォルダを出力する
  const subFolderCount = node.subFolders.length;
  for (let i = 0; i < subFolderCount; i++) {
    const isLastSubfolderAmongSiblings =
      i === subFolderCount - 1 && !node.hasMoreSubfolders;
    // Children are never the root node being processed initially.
    // 子が「最初に処理するルートノード」になることはない。
    formatStructure(
      node.subFolders[i],
      indentForChildren,
      isLastSubfolderAmongSiblings,
      false,
      builder,
    );
  }
  if (node.hasMoreSubfolders) {
    builder.push(`${indentForChildren}└───${TRUNCATION_INDICATOR}`);
  }
}

// --- Main Exported Function ---
// （メインのエクスポート関数）

/**
 * Generates a string representation of a directory's structure,
 * limiting the number of items displayed. Ignored folders are shown
 * followed by '...' instead of their contents.
 *
 * 日本語
 * 表示項目数を制限しつつ、ディレクトリ構造を文字列で表現する。無視対象のフォルダは中身の代わりに
 * 後ろに '...' を付けて表示する。
 * 【補足】エラー時も例外は投げず、"Error" で始まるエラーメッセージ文字列を返す（LLM 向けコンテキストにそのまま入れられるように）。
 * 出力の先頭は "Showing up to N items:" の行と、解決済みの絶対パスのヘッダー行になる。
 *
 * @param directory The absolute or relative path to the directory. （ディレクトリの絶対パスまたは相対パス。相対ならカレントディレクトリ基準で解決）
 * @param options Optional configuration settings. （任意の設定。未指定の項目は既定値で埋める）
 * @returns A promise resolving to the formatted folder structure string. （整形済みフォルダ構造文字列で解決される Promise）
 */
export async function getFolderStructure(
  directory: string,
  options?: FolderStructureOptions,
): Promise<string> {
  const resolvedPath = path.resolve(directory);
  const mergedOptions: MergedFolderStructureOptions = {
    maxItems: options?.maxItems ?? MAX_ITEMS,
    ignoredFolders: options?.ignoredFolders ?? DEFAULT_IGNORED_FOLDERS,
    fileIncludePattern: options?.fileIncludePattern,
    fileService: options?.fileService,
    fileFilteringOptions:
      options?.fileFilteringOptions ?? DEFAULT_FILE_FILTERING_OPTIONS,
  };

  try {
    // 1. Read the structure using BFS, respecting maxItems
    // 1. maxItems を守りながら、BFS で構造を読み取る
    const structureRoot = await readFullStructure(resolvedPath, mergedOptions);

    if (!structureRoot) {
      return `Error: Could not read directory "${resolvedPath}". Check path and permissions.`;
    }

    // 2. Format the structure into a string
    // 2. 構造を文字列に整形する
    const structureLines: string[] = [];
    // Pass true for isRoot for the initial call
    // 最初の呼び出しでは isRoot に true を渡す
    formatStructure(structureRoot, '', true, true, structureLines);

    // 3. Build the final output string
    // 3. 最終的な出力文字列を組み立てる
    return `Showing up to ${mergedOptions.maxItems} items:\n\n${resolvedPath}${path.sep}\n${structureLines.join('\n')}`;
  } catch (error: unknown) {
    debugLogger.error(
      `Error getting folder structure for ${resolvedPath}:`,
      error,
    );
    return `Error processing directory "${resolvedPath}": ${getErrorMessage(error)}`;
  }
}

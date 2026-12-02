/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QWEN.md などのコンテキスト（メモリ）ファイル内の `@path/to/file` 記法を
// 解決し、参照先ファイルの内容をインライン展開する「インポート処理」。
// 主な呼び出し元: packages/core/src/memory/memoryDiscovery.ts（発見した各コンテキストファイルを読み込む際に
// processImports() を呼び、取り込んだファイルを onFileImported コールバックで通知する）。
// 出力形式は 2 種類:
//   - 'tree': 元の位置に `<!-- Imported from: ... -->` で囲んで展開（入れ子構造を保持）
//   - 'flat': 到達した全ファイルを重複なく `--- File: ... ---` 区切りで並べる
// 安全策: コードブロック内の `@` は無視、プロジェクトルート外へのパス（パストラバーサル）や URL は拒否、
// 循環インポートと深さ（既定 5）を制限。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isSubpath } from './paths.js';
import { marked, type Token } from 'marked';
import { createDebugLogger } from './debugLogger.js';
import { findProjectRoot } from './projectRoot.js';

const logger = createDebugLogger('IMPORT_PROCESSOR');

/**
 * Interface for tracking import processing state to prevent circular imports
 *
 * 日本語
 * 循環インポートを防ぐために、インポート処理の状態を追跡するインターフェース。
 * 【補足】processedFiles: 現在のインポート連鎖で既に処理したファイル（tree 形式で使用）
 * topLevelFiles: memoryDiscovery がトップレベルとして別途読み込むファイル（二重取り込み防止）
 * maxDepth / currentDepth: 入れ子の深さ上限と現在の深さ
 */
interface ImportState {
  processedFiles: Set<string>;
  topLevelFiles?: ReadonlySet<string>;
  maxDepth: number;
  currentDepth: number;
  currentFile?: string; // Track the current file being processed （現在処理中のファイルを記録）
}

// 【補足】指定パスがトップレベルのコンテキストファイルかを判定する。字面パスで見つからなければ
// realpath（シンボリックリンク解決後の実体パス）でも確認する。実体パスを取れなければ false。
async function isTopLevelFile(
  filePath: string,
  topLevelFiles?: ReadonlySet<string>,
): Promise<boolean> {
  if (!topLevelFiles) return false;
  if (topLevelFiles.has(filePath)) return true;
  try {
    return topLevelFiles.has(await fs.realpath(filePath));
  } catch {
    return false;
  }
}

/**
 * Interface representing a file in the import tree
 *
 * 日本語
 * インポートツリー内の 1 ファイルを表すインターフェース。
 */
export interface MemoryFile {
  path: string;
  imports?: MemoryFile[]; // Direct imports, in the order they were imported （直接インポートしたファイル。インポート順）
}

/**
 * Result of processing imports
 *
 * 日本語
 * インポート処理の結果（展開後の内容とインポートツリー）。
 */
export interface ProcessImportsResult {
  content: string;
  importTree: MemoryFile;
}

// 【補足】ファイルを取り込んだときの通知内容（取り込んだファイルと、取り込み元の親ファイル）。
export interface ImportedFileNotification {
  filePath: string;
  parentFilePath: string;
}

// 【補足】onFileImported: ファイルを取り込むたびに呼ばれるコールバック（同期・非同期どちらも可）。
// memoryDiscovery.ts はこれでフック（InstructionsLoaded）通知を行う。
export interface ProcessImportsOptions {
  onFileImported?: (
    notification: ImportedFileNotification,
  ) => void | Promise<void>;
}

// 【補足】コールバックを呼ぶ。コールバックの失敗はインポート処理全体を止めないよう、警告ログだけにする。
async function notifyFileImported(
  options: ProcessImportsOptions | undefined,
  notification: ImportedFileNotification,
): Promise<void> {
  try {
    await options?.onFileImported?.(notification);
  } catch (error) {
    logger.warn(
      `onFileImported callback failed for ${notification.filePath}: ${
        hasMessage(error) ? error.message : 'Unknown error'
      }`,
    );
  }
}

// `findProjectRoot` now lives in `./projectRoot.ts` and is shared with
// memoryDiscovery. It returns `string | null`; `processImports` below
// preserves the previous "fall back to startDir" contract at the call
// site, so behavior for code paths that don't care about the difference
// (a non-git scratch dir for example) is unchanged.
// `findProjectRoot` は現在 `./projectRoot.ts` にあり、memoryDiscovery と共有されている。
// 戻り値は `string | null`。下の `processImports` は呼び出し箇所で従来の「startDir にフォールバック」の
// 約束事を維持しているので、その違いを気にしないコード経路（例: git 管理外の作業用ディレクトリ）の挙動は変わらない。

// Add a type guard for error objects
// エラーオブジェクト用の型ガードを追加する
function hasMessage(err: unknown): err is { message: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'message' in err &&
    typeof (err as { message: unknown }).message === 'string'
  );
}

// Helper to find all code block and inline code regions using marked
// marked を使ってすべてのコードブロックとインラインコードの範囲を探すヘルパー
// 【注意: 実装との差異】上の 1 行コメントは下の findImports ではなく、後方の findCodeRegions() の説明。
/**
 * Finds all import statements in content without using regex
 * @returns Array of {start, _end, path} objects for each import found
 *
 * 日本語
 * 正規表現を使わずに、内容中のすべてのインポート文を探す。
 * 戻り値: 見つかった各インポートの {start, _end, path} オブジェクトの配列
 * 【補足】`@` の直前が空白（または行頭）で、パスが `.`・`/`・英字で始まるものをインポートとみなす。
 * start は `@` の位置、_end はパス末尾の次の位置。メールアドレス（user@example.com）は直前が
 * 空白でないので除外される。コードブロック内かどうかはここでは判定しない（呼び出し側で findCodeRegions と照合）。
 */
function findImports(
  content: string,
): Array<{ start: number; _end: number; path: string }> {
  const imports: Array<{ start: number; _end: number; path: string }> = [];
  let i = 0;
  const len = content.length;

  while (i < len) {
    // Find next @ symbol
    // 次の @ 記号を探す
    i = content.indexOf('@', i);
    if (i === -1) break;

    // Check if it's a word boundary (not part of another word)
    // 単語境界か（他の単語の一部でないか）を確認する
    if (i > 0 && !isWhitespace(content[i - 1])) {
      i++;
      continue;
    }

    // Find the end of the import path (whitespace or newline)
    // インポートパスの終わり（空白または改行）を探す
    let j = i + 1;
    while (
      j < len &&
      !isWhitespace(content[j]) &&
      content[j] !== '\n' &&
      content[j] !== '\r'
    ) {
      j++;
    }

    // Extract the path (everything after @)
    // パス（@ より後ろすべて）を取り出す
    const importPath = content.slice(i + 1, j);

    // Basic validation (starts with ./ or / or letter)
    // 基本的な検証（./ または / または英字で始まる）
    if (
      importPath.length > 0 &&
      (importPath[0] === '.' ||
        importPath[0] === '/' ||
        isLetter(importPath[0]))
    ) {
      imports.push({
        start: i,
        _end: j,
        path: importPath,
      });
    }

    i = j + 1;
  }

  return imports;
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

function isLetter(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || // A-Z （大文字）
    (code >= 97 && code <= 122)
  ); // a-z （小文字）
}

/**
 * Checks if an error is a "file not found" error (ENOENT)
 *
 * 日本語
 * エラーが「ファイルが見つからない」エラー（ENOENT）かどうかを確認する。
 */
function isFileNotFoundError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === 'ENOENT'
  );
}

// 【補足】Markdown を marked の字句解析器（lexer）でトークン化し、コードブロック（```）と
// インラインコード（`...`）の [開始, 終了) オフセット範囲を集める。トークンは入れ子になっているので、
// 親トークンの raw 文字列内で子の raw を検索して絶対オフセットを再帰的に計算する。
// コード中の `@foo` をインポートと誤認しないために使う。
function findCodeRegions(content: string): Array<[number, number]> {
  const regions: Array<[number, number]> = [];
  const tokens = marked.lexer(content);
  let offset = 0;

  function walk(token: Token, baseOffset: number) {
    if (token.type === 'code' || token.type === 'codespan') {
      regions.push([baseOffset, baseOffset + token.raw.length]);
    }

    if ('tokens' in token && token.tokens) {
      let childOffset = 0;
      for (const child of token.tokens) {
        const childIndexInParent = token.raw.indexOf(child.raw, childOffset);
        if (childIndexInParent === -1) {
          logger.error(
            `Could not find child token in parent raw content. Aborting parsing for this branch. Child raw: "${child.raw}"`,
          );
          break;
        }
        walk(child, baseOffset + childIndexInParent);
        childOffset = childIndexInParent + child.raw.length;
      }
    }
  }

  for (const token of tokens) {
    walk(token, offset);
    offset += token.raw.length;
  }

  return regions;
}

/**
 * Processes import statements in QWEN.md content
 * Supports @path/to/file syntax for importing content from other files
 * @param content - The content to process for imports
 * @param basePath - The directory path where the current file is located
 * @param importState - State tracking for circular import prevention
 * @param projectRoot - The project root directory for allowed directories
 * @param importFormat - The format of the import tree
 * @returns Processed content with imports resolved and import tree
 *
 * 日本語
 * QWEN.md の内容に含まれるインポート文を処理する。
 * 他ファイルの内容を取り込むための @path/to/file 構文に対応する。
 * content: インポートを処理する内容 / basePath: 現在のファイルがあるディレクトリ
 * importState: 循環インポート防止のための状態追跡 / projectRoot: 許可ディレクトリとなるプロジェクトルート
 * importFormat: インポートツリーの形式（'flat' | 'tree'）
 * 戻り値: インポートを解決した内容とインポートツリー
 * 【補足】JSDoc に無い options は ProcessImportsOptions（取り込み通知コールバック）。
 * tree 形式では自分自身を再帰呼び出しして入れ子を展開する。
 */
export async function processImports(
  content: string,
  basePath: string,
  importState: ImportState = {
    processedFiles: new Set(),
    maxDepth: 5,
    currentDepth: 0,
  },
  projectRoot?: string,
  importFormat: 'flat' | 'tree' = 'tree',
  options: ProcessImportsOptions = {},
): Promise<ProcessImportsResult> {
  if (!projectRoot) {
    // Preserve the previous local helper's contract: if no `.git`
    // ancestor exists, fall back to the absolute basePath so
    // `@`-imports can still resolve relatively.
    // 以前のローカルヘルパーの約束事を維持する: `.git` を持つ祖先が無ければ、絶対パス化した basePath に
    // フォールバックし、`@` インポートを相対的に解決できるようにする。
    // 【補足】このプロジェクトルートが「インポートを許可するディレクトリ」になる（外側は拒否）。
    projectRoot = (await findProjectRoot(basePath)) ?? path.resolve(basePath);
  }

  if (importState.currentDepth >= importState.maxDepth) {
    logger.warn(
      `Maximum import depth (${importState.maxDepth}) reached. Stopping import processing.`,
    );
    return {
      content,
      importTree: { path: importState.currentFile || 'unknown' },
    };
  }

  // --- FLAT FORMAT LOGIC ---
  // --- flat 形式の処理 ---
  if (importFormat === 'flat') {
    // Collect files in order of first encounter, deduplicated by the depth map
    // below rather than by a plain set.
    // 最初に出会った順にファイルを集める。重複排除は単純な集合ではなく下の深さマップで行う。
    const flatFiles: Array<{ path: string; content: string }> = [];
    // Track the shallowest depth each file has been expanded at, rather than a
    // plain "seen" set. Once a depth limit exists the two differ: a file first
    // reached down a long chain is truncated there, and a later, shallower route
    // to that same file -- comfortably inside the limit -- would be dismissed as
    // already seen, so its own imports would never be expanded. Recording the
    // depth lets the shallower route re-expand it while the file itself is still
    // emitted only once.
    // 単純な「既出」集合ではなく、各ファイルを展開した最も浅い深さを記録する。深さ制限があると両者は異なる:
    // 長い連鎖の先で最初に到達したファイルはそこで打ち切られ、後から（制限内に十分収まる）より浅い経路で
    // 同じファイルに到達しても既出として捨てられ、そのファイル自身のインポートが一度も展開されなくなる。
    // 深さを記録することで、ファイル自体の出力は 1 回のまま、より浅い経路で再展開できるようにする。
    const expandedAt = new Map<string, number>();

    // Helper to recursively process imports
    // インポートを再帰的に処理するヘルパー（関数内関数。外側の flatFiles / expandedAt をクロージャで共有する）
    async function processFlat(
      fileContent: string,
      fileBasePath: string,
      filePath: string,
      depth: number,
    ) {
      // Normalize the file path to ensure consistent comparison
      // 比較を一貫させるためファイルパスを正規化する
      const normalizedPath = path.normalize(filePath);

      // Already expanded by an equally shallow or shallower route, so this one
      // cannot reach anything new. This is also what stops cycles: a repeat
      // visit always arrives at a greater depth.
      // 同じかより浅い経路で既に展開済みなので、この経路で新たに到達できるものはない。
      // これが循環も止める: 再訪問は必ずより深い深さで到着するため。
      const seenAt = expandedAt.get(normalizedPath);
      if (seenAt !== undefined && seenAt <= depth) return;

      // Add this file to the flat list, once, however many routes reach it.
      // 何本の経路で到達しても、このファイルを flat リストに 1 回だけ追加する。
      if (seenAt === undefined) {
        flatFiles.push({ path: normalizedPath, content: fileContent });
      }

      // Record before recursing to prevent infinite recursion.
      // 無限再帰を防ぐため、再帰する前に記録する。
      expandedAt.set(normalizedPath, depth);

      // Stop descending once the depth limit is reached, matching what the tree
      // path does at the top of processImports: the file sitting at the limit is
      // still included, its own imports are simply not expanded.
      // 深さ制限に達したら下降をやめる。processImports 冒頭で tree 経路が行うのと同じで、
      // 制限位置にあるファイル自体は含めるが、そのファイルのインポートは展開しない。
      if (depth >= importState.maxDepth) {
        logger.warn(
          `Maximum import depth (${importState.maxDepth}) reached at ${normalizedPath}. Stopping import processing.`,
        );
        return;
      }

      // Find imports in this file
      // このファイル内のインポートを探す
      const codeRegions = findCodeRegions(fileContent);
      const imports = findImports(fileContent);

      // Process imports in reverse order to handle indices correctly
      // インデックスを正しく扱うため、インポートを逆順に処理する
      // 【補足】flat 形式では内容を書き換えないのでインデックスずれは起きない。結果として、1 ファイル内の
      // インポートは記述と逆の順で flatFiles に追加される点に注意。
      for (let i = imports.length - 1; i >= 0; i--) {
        const { start, path: importPath } = imports[i];

        // Skip if inside a code region
        // コード範囲内ならスキップする
        if (
          codeRegions.some(
            ([regionStart, regionEnd]) =>
              start >= regionStart && start < regionEnd,
          )
        ) {
          continue;
        }

        // Validate import path
        // インポートパスを検証する（プロジェクトルート外や URL は黙ってスキップ）
        if (
          !validateImportPath(importPath, fileBasePath, [projectRoot || ''])
        ) {
          continue;
        }

        const fullPath = path.resolve(fileBasePath, importPath);
        if (await isTopLevelFile(fullPath, importState.topLevelFiles)) continue;
        const normalizedFullPath = path.normalize(fullPath);

        // Skip if already expanded from here or shallower, so the file is not
        // re-read when the recursion would immediately return anyway.
        // ここから、またはより浅い位置で既に展開済みならスキップする。どうせ再帰がすぐ戻るのに
        // ファイルを読み直さないため。
        const childSeenAt = expandedAt.get(normalizedFullPath);
        if (childSeenAt !== undefined && childSeenAt <= depth + 1) continue;

        try {
          await fs.access(fullPath);
          const importedContent = await fs.readFile(fullPath, 'utf-8');

          // Process the imported file
          // インポートしたファイルを処理する
          await processFlat(
            importedContent,
            path.dirname(fullPath),
            normalizedFullPath,
            depth + 1,
          );
          // Announce a file the first time it is reached, matching the single
          // copy of it in the flat output. A file first met down a truncated
          // route is re-expanded when a shallower route reaches it, and that
          // second pass must not announce it again: nothing downstream
          // de-duplicates, so the consumer would see one loaded file reported
          // twice under two different parents. `childSeenAt` is read before
          // the recursion above, which is what makes it a first-visit test --
          // afterwards the entry always reads `depth + 1`.
          // flat 出力に 1 部だけ含まれるのに合わせ、ファイルは最初に到達したときに告知する。打ち切られた経路で
          // 最初に出会ったファイルは、より浅い経路で到達したときに再展開されるが、その 2 回目で再告知しては
          // ならない。下流では重複排除しないので、利用側は 1 つの読み込み済みファイルを異なる 2 つの親の下で
          // 2 回報告されることになる。`childSeenAt` は上の再帰の前に読んでいるので初回訪問の判定になる
          // （再帰後はそのエントリは常に `depth + 1` になる）。
          if (childSeenAt === undefined) {
            await notifyFileImported(options, {
              filePath: normalizedFullPath,
              parentFilePath: normalizedPath,
            });
          }
        } catch (error) {
          // If file doesn't exist, silently skip this import (it's not a real import)
          // Only log warnings for other types of errors
          // ファイルが存在しなければ、このインポートは黙ってスキップする（本物のインポートではない）。
          // それ以外の種類のエラーだけ警告ログを出す。
          if (!isFileNotFoundError(error)) {
            logger.warn(
              `Failed to import ${fullPath}: ${hasMessage(error) ? error.message : 'Unknown error'}`,
            );
          }
          // Continue with other imports even if one fails
          // 1 つが失敗しても他のインポートの処理を続ける
        }
      }
    }

    // Start with the root file (current file)
    // ルートファイル（現在のファイル）から始める
    const rootPath = path.normalize(
      importState.currentFile || path.resolve(basePath),
    );
    // Start from the depth already spent rather than 0, so the two formats
    // budget from the same origin. Every caller today enters flat mode at
    // depth 0, which makes this a no-op for them, but a caller arriving with
    // budget already spent would otherwise get the full limit over again in
    // flat mode while tree mode gave it only what was left.
    // 0 からではなく既に消費した深さから始め、両形式が同じ起点で予算（深さ）を数えるようにする。現在の
    // 呼び出し元はすべて深さ 0 で flat モードに入るので実質何も変わらないが、既に予算を消費した状態で
    // 来た呼び出し元は、tree モードでは残りしか得られないのに flat モードでは制限いっぱいを再び得てしまう。
    await processFlat(content, basePath, rootPath, importState.currentDepth);

    // Concatenate all unique files in order, Claude-style
    // 重複のないすべてのファイルを順に、Claude 風の形式で連結する
    const flatContent = flatFiles
      .map(
        (f) =>
          `--- File: ${f.path} ---\n${f.content.trim()}\n--- End of File: ${f.path} ---`,
      )
      .join('\n\n');

    return {
      content: flatContent,
      importTree: { path: rootPath }, // Tree not meaningful in flat mode （flat モードではツリーに意味が無い）
    };
  }

  // --- TREE FORMAT LOGIC (existing) ---
  // --- tree 形式の処理（既存） ---
  // 【補足】インポートを先頭から順に処理し、インポート文の位置に展開結果（またはエラーコメント）を差し込みながら
  // result 文字列を組み立てる。
  const codeRegions = findCodeRegions(content);
  let result = '';
  let lastIndex = 0;
  const imports: MemoryFile[] = [];
  const importsList = findImports(content);

  for (const { start, _end, path: importPath } of importsList) {
    // Add content before this import
    // このインポートより前の内容を追加する
    result += content.substring(lastIndex, start);
    lastIndex = _end;

    // Skip if inside a code region
    // コード範囲内ならスキップする（元の `@path` 文字列をそのまま残す）
    if (codeRegions.some(([s, e]) => start >= s && start < e)) {
      result += `@${importPath}`;
      continue;
    }
    // Validate import path to prevent path traversal attacks
    // パストラバーサル攻撃を防ぐためインポートパスを検証する
    if (!validateImportPath(importPath, basePath, [projectRoot || ''])) {
      result += `<!-- Import failed: ${importPath} - Path traversal attempt -->`;
      continue;
    }
    const fullPath = path.resolve(basePath, importPath);
    if (
      importState.processedFiles.has(fullPath) ||
      (await isTopLevelFile(fullPath, importState.topLevelFiles))
    ) {
      result += `<!-- File already processed: ${importPath} -->`;
      continue;
    }
    try {
      await fs.access(fullPath);
      const fileContent = await fs.readFile(fullPath, 'utf-8');
      // Mark this file as processed for this import chain
      // このインポート連鎖でこのファイルを処理済みとしてマークする
      // 【補足】processedFiles を複製してから追加するので、「同じ連鎖（祖先）内の循環」だけを防ぎ、
      // 兄弟の別経路から同じファイルを取り込むことは許される。
      const newImportState: ImportState = {
        ...importState,
        processedFiles: new Set(importState.processedFiles),
        currentDepth: importState.currentDepth + 1,
        currentFile: fullPath,
      };
      newImportState.processedFiles.add(fullPath);
      const imported = await processImports(
        fileContent,
        path.dirname(fullPath),
        newImportState,
        projectRoot,
        importFormat,
        options,
      );
      result += `<!-- Imported from: ${importPath} -->\n${imported.content}\n<!-- End of import from: ${importPath} -->`;
      imports.push(imported.importTree);
      await notifyFileImported(options, {
        filePath: fullPath,
        parentFilePath: importState.currentFile ?? path.resolve(basePath),
      });
    } catch (err: unknown) {
      // If file doesn't exist, preserve the original @path text (it's not a real import)
      // ファイルが存在しなければ元の @path テキストを残す（本物のインポートではない）
      if (isFileNotFoundError(err)) {
        result += `@${importPath}`;
        continue;
      }
      // For other errors, log and add error comment
      // その他のエラーはログを出し、エラーコメントを追加する
      let message = 'Unknown error';
      if (hasMessage(err)) {
        message = err.message;
      } else if (typeof err === 'string') {
        message = err;
      }
      logger.error(`Failed to import ${importPath}: ${message}`);
      result += `<!-- Import failed: ${importPath} - ${message} -->`;
    }
  }
  // Add any remaining content after the last match
  // 最後のマッチより後に残った内容を追加する
  result += content.substring(lastIndex);

  return {
    content: result,
    importTree: {
      path: importState.currentFile || 'unknown',
      imports: imports.length > 0 ? imports : undefined,
    },
  };
}

// 【補足】インポートパスが許可ディレクトリ（通常はプロジェクトルート）配下に解決されるかを検証する。
// `../../etc/passwd` のようなパストラバーサルや、file:// / http(s):// の URL を拒否する。
export function validateImportPath(
  importPath: string,
  basePath: string,
  allowedDirectories: string[],
): boolean {
  // Reject URLs
  // URL を拒否する
  if (/^(file|https?):\/\//.test(importPath)) {
    return false;
  }

  const resolvedPath = path.resolve(basePath, importPath);

  return allowedDirectories.some((allowedDir) =>
    isSubpath(allowedDir, resolvedPath),
  );
}

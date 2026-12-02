/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { homedir } from 'node:os';
import {
  getAllMemoryFilenames,
  LOCAL_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { processImports } from '../utils/memoryImportProcessor.js';
import { isSubpath, QWEN_DIR, tildeifyPath } from '../utils/paths.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { findProjectRoot } from '../utils/projectRoot.js';
import {
  loadRules,
  type ExtensionRuleSource,
  type RuleFile,
} from '../config/rulesDiscovery.js';
import type {
  InstructionLoadReason,
  InstructionMemoryType,
} from '../hooks/types.js';

// 【補足】このファイルの役割: QWEN.md / AGENTS.md などの「コンテキストファイル（指示ファイル、
// 本リポジトリでは “memory” とも呼ぶ）」を階層的に探索・読み込み・連結し、システムプロンプトに
// 埋め込む文字列を作る。あわせて `.qwen/rules/` のルールファイルも読み込む。
// 探索対象: グローバル（~/.qwen/QWEN.md）、ホーム直下、CWD からプロジェクトルートまでの各階層、
// include ディレクトリ、拡張機能（extension）のコンテキストファイル、`<projectRoot>/.qwen/QWEN.local.md`。
// 主な呼び出し元: packages/core/src/config/config.ts（メモリの再読み込み）、
// packages/cli/src/config/config.ts（起動時の読み込み）、packages/cli/src/ui/commands/directoryCommand.tsx。
// 注意: ここでの “memory” は自動メモリ（packages/core/src/memory/paths.ts 等）とは別物の、
// ユーザーが書く指示ファイルのこと。

const logger = createDebugLogger('MEMORY_DISCOVERY');

// 【補足】読み込んだファイル 1 件。読み込み失敗時は content=null。
interface MemoryFileContent {
  filePath: string;
  content: string | null;
}

// 【補足】指示ファイルが読み込まれたことを通知するイベントの内容。InstructionsLoaded フック
// （packages/core/src/hooks/）に渡される。loadReason='include' は @import で取り込まれたファイル。
export interface InstructionsLoadedNotification {
  filePath: string;
  memoryType: InstructionMemoryType;
  loadReason: InstructionLoadReason;
  triggerFilePath?: string;
  parentFilePath?: string;
}

// 【補足】探索対象ディレクトリ（include ディレクトリ + CWD）ごとにコンテキストファイルのパスを集め、
// 重複を除いて返す。implicitDiscoveryEnabled=false（explicitOnly）なら CWD は含めず、
// 各ディレクトリ直下のファイルだけを見る。Set は挿入順を保つので、結果の順序は発見順になる。
async function getMemoryFilePathsInternal(
  currentWorkingDirectory: string,
  includeDirectoriesToReadMemory: readonly string[],
  userHomePath: string,
  fileService: FileDiscoveryService,
  extensionContextFilePaths: string[] = [],
  folderTrust: boolean,
  implicitDiscoveryEnabled: boolean = true,
): Promise<string[]> {
  const dirs = new Set<string>(
    implicitDiscoveryEnabled
      ? [...includeDirectoriesToReadMemory, currentWorkingDirectory]
      : [...includeDirectoriesToReadMemory],
  );

  // Process directories in parallel with concurrency limit to prevent EMFILE errors
  // （EMFILE エラー（開いているファイル数の上限超過）を防ぐため、同時実行数を制限して並列処理する。）
  // 【補足】10 件ずつのバッチに分け、各バッチを Promise.allSettled で待つ。allSettled は
  // 一部が失敗しても全件の結果（成功/失敗）を返す（Promise.all は 1 件失敗で即座に reject）。
  const CONCURRENT_LIMIT = 10;
  const dirsArray = Array.from(dirs);
  const pathsArrays: string[][] = [];

  for (let i = 0; i < dirsArray.length; i += CONCURRENT_LIMIT) {
    const batch = dirsArray.slice(i, i + CONCURRENT_LIMIT);
    const batchPromises = batch.map((dir) =>
      getMemoryFilePathsInternalForEachDir(
        dir,
        userHomePath,
        fileService,
        extensionContextFilePaths,
        folderTrust,
        implicitDiscoveryEnabled,
      ),
    );

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        pathsArrays.push(result.value);
      } else {
        const error = result.reason;
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Error discovering files in directory: ${message}`);
        // Continue processing other directories
        // （他のディレクトリの処理を続ける。）
      }
    }
  }

  const paths = pathsArrays.flat();
  return Array.from(new Set<string>(paths));
}

// 【補足】1 つのディレクトリについて、設定されたファイル名（QWEN.md、AGENTS.md など）ごとに探索する:
//   - explicitOnly: そのディレクトリ直下のファイルのみ。
//   - 通常: グローバルファイル（~/.qwen/<名前>）を常に追加し、さらに
//     - ホームディレクトリなら、ホーム直下のファイルのみ。
//     - それ以外かつフォルダ信頼（folderTrust）済みなら、CWD からプロジェクトルート（無ければ
//       ホームの親）まで上方向に遡って探索する。上位のものほど先に並ぶ（unshift）。
//   最後に拡張機能のコンテキストファイルを追加する。
async function getMemoryFilePathsInternalForEachDir(
  dir: string,
  userHomePath: string,
  fileService: FileDiscoveryService,
  extensionContextFilePaths: string[] = [],
  folderTrust: boolean,
  implicitDiscoveryEnabled: boolean = true,
): Promise<string[]> {
  const allPaths = new Set<string>();
  const memoryFilenames = getAllMemoryFilenames();

  for (const memoryFilename of memoryFilenames) {
    const resolvedHome = path.resolve(userHomePath);
    const globalQwenDir = Storage.getGlobalQwenDir();
    const globalMemoryPath = path.join(globalQwenDir, memoryFilename);

    // Handle the case where we're in the home directory (dir is empty string or home path)
    // （ホームディレクトリにいる場合（dir が空文字列かホームのパス）を扱う。）
    const resolvedDir = dir ? path.resolve(dir) : resolvedHome;
    const isHomeDirectory = resolvedDir === resolvedHome;

    if (!implicitDiscoveryEnabled) {
      const explicitContextPath = path.join(resolvedDir, memoryFilename);
      try {
        await fs.access(explicitContextPath, fsSync.constants.R_OK);
        allPaths.add(explicitContextPath);
        logger.debug(
          `Found readable explicit ${memoryFilename}: ${explicitContextPath}`,
        );
      } catch {
        // Not found, which is okay for explicit-only discovery.
        // （見つからない。明示指定のみの探索では問題ない。）
      }
    } else {
      // This part that finds the global file always runs.
      // （グローバルファイルを探すこの部分は常に実行される。）
      try {
        await fs.access(globalMemoryPath, fsSync.constants.R_OK);
        allPaths.add(globalMemoryPath);
        logger.debug(
          `Found readable global ${memoryFilename}: ${globalMemoryPath}`,
        );
      } catch {
        // It's okay if it's not found.
        // （見つからなくても問題ない。）
      }
    }

    if (!implicitDiscoveryEnabled) {
      continue;
    }

    if (isHomeDirectory) {
      // For home directory, only check for QWEN.md directly in the home directory
      // （ホームディレクトリの場合は、ホーム直下の QWEN.md だけを確認する。）
      const homeContextPath = path.join(resolvedHome, memoryFilename);
      try {
        await fs.access(homeContextPath, fsSync.constants.R_OK);
        if (homeContextPath !== globalMemoryPath) {
          allPaths.add(homeContextPath);
          logger.debug(
            `Found readable home ${memoryFilename}: ${homeContextPath}`,
          );
        }
      } catch {
        // Not found, which is okay
        // （見つからない。問題ない。）
      }
    } else if (dir && folderTrust) {
      // FIX: Only perform the workspace search (upward scan from CWD to project root)
      // if a valid currentWorkingDirectory is provided and it's not the home directory.
      // （修正: ワークスペースの探索（CWD からプロジェクトルートへの上方向スキャン）は、有効な
      // currentWorkingDirectory が与えられ、かつホームディレクトリでない場合にのみ行う。）
      // 【補足】folderTrust が false（未信頼フォルダ）ならプロジェクト内のファイルは読まない
      // （悪意あるリポジトリの指示ファイルによるプロンプトインジェクション対策【推測】）。
      const resolvedCwd = path.resolve(dir);
      logger.debug(
        `Searching for ${memoryFilename} starting from CWD: ${resolvedCwd}`,
      );

      const projectRoot = await findProjectRoot(resolvedCwd);
      logger.debug(`Determined project root: ${projectRoot ?? 'None'}`);

      const upwardPaths: string[] = [];
      let currentDir = resolvedCwd;
      const ultimateStopDir = projectRoot ?? path.dirname(resolvedHome);

      while (currentDir && currentDir !== path.dirname(currentDir)) {
        if (
          currentDir === globalQwenDir ||
          currentDir === path.join(resolvedHome, QWEN_DIR)
        ) {
          break;
        }

        const potentialPath = path.join(currentDir, memoryFilename);
        try {
          await fs.access(potentialPath, fsSync.constants.R_OK);
          if (potentialPath !== globalMemoryPath) {
            upwardPaths.unshift(potentialPath);
          }
        } catch {
          // Not found, continue.
          // （見つからない。続行する。）
        }

        if (currentDir === ultimateStopDir) {
          break;
        }

        currentDir = path.dirname(currentDir);
      }
      upwardPaths.forEach((p) => allPaths.add(p));
    }
  }

  // Add extension context file paths.
  // （拡張機能のコンテキストファイルのパスを追加する。）
  for (const extensionPath of extensionContextFilePaths) {
    allPaths.add(extensionPath);
  }

  const finalPaths = Array.from(allPaths);

  logger.debug(
    `Final ordered ${getAllMemoryFilenames()} paths to read: ${JSON.stringify(
      finalPaths,
    )}`,
  );
  return finalPaths;
}

/**
 * Deduplicates discovered context files by canonical file identity so one
 * physical file reached through multiple lexical paths (e.g. a workspace
 * QWEN.md that symlinks to an ancestor QWEN.md) is read, attached, and
 * announced only once (#9597). The first-discovered lexical path is kept
 * so ordering, display, and relative @import resolution are unchanged.
 * Paths whose canonical identity cannot be resolved (broken symlink,
 * unreadable file) fall back to their resolved lexical path, preserving
 * the pre-existing behavior for those entries.
 *
 * 日本語
 * 発見したコンテキストファイルを正規のファイル同一性（canonical identity、realpath）で重複排除し、
 * 複数の字面上のパスから到達できる 1 つの物理ファイル（例: 祖先の QWEN.md へのシンボリックリンクに
 * なっているワークスペースの QWEN.md）を、読み込み・添付・告知とも 1 回だけにする（#9597）。
 * 最初に発見された字面上のパスを残すので、順序・表示・相対 @import の解決は変わらない。
 * 正規の同一性を解決できないパス（壊れたシンボリックリンク、読めないファイル）は、解決済みの
 * 字面パスにフォールバックし、それらのエントリについては従来の挙動を維持する。
 * 【補足】戻り値の topLevelFiles には字面パスと実体パスの両方を入れる。processImports() が
 * 「トップレベルとして既に読み込むファイル」を @import で二重に取り込まないための判定に使う。
 */
async function dedupeByCanonicalIdentity(
  filePaths: string[],
): Promise<{ filePaths: string[]; topLevelFiles: Set<string> }> {
  const seenIdentities = new Set<string>();
  const dedupedPaths: string[] = [];
  const topLevelFiles = new Set<string>();
  for (const filePath of filePaths) {
    let identity = path.resolve(filePath);
    try {
      identity = await fs.realpath(filePath);
    } catch {
      // Keep the lexical identity so unreadable/unresolvable entries are
      // still handled exactly as before downstream.
      // （字面上の同一性を保持し、読めない/解決できないエントリも後続でこれまでどおり扱われるようにする。）
    }
    if (!seenIdentities.has(identity)) {
      seenIdentities.add(identity);
      dedupedPaths.push(filePath);
      topLevelFiles.add(path.resolve(filePath));
      topLevelFiles.add(identity);
    }
  }
  return { filePaths: dedupedPaths, topLevelFiles };
}

// 【補足】ファイルを並列（最大 20 件ずつ）で読み込み、@import を展開した内容を返す。
// - 読み込み・@import 展開が成功するごとに onInstructionsLoaded コールバックで通知する
//   （通知の失敗はログのみで処理は継続）。
// - 読み込みに失敗したファイルも content=null で結果に含める（後段で添付対象から除外される）。
// - @import の最大深さは 5。
async function readMemoryFiles(
  filePaths: string[],
  topLevelFiles: ReadonlySet<string>,
  importFormat: 'flat' | 'tree' = 'tree',
  getMemoryType: (filePath: string) => InstructionMemoryType,
  onInstructionsLoaded?: (
    notification: InstructionsLoadedNotification,
  ) => void | Promise<void>,
  loadReason: Exclude<InstructionLoadReason, 'include'> = 'session_start',
): Promise<MemoryFileContent[]> {
  // Process files in parallel with concurrency limit to prevent EMFILE errors
  // （EMFILE エラーを防ぐため、同時実行数を制限して並列処理する。）
  const CONCURRENT_LIMIT = 20; // Higher limit for file reads as they're typically faster （ファイル読み込みは通常速いので上限を高めにしている）
  const results: MemoryFileContent[] = [];
  const notifyInstructionsLoaded = async (
    notification: InstructionsLoadedNotification,
  ) => {
    try {
      await onInstructionsLoaded?.(notification);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `InstructionsLoaded notification failed for ${notification.filePath}: ${message}`,
      );
    }
  };

  for (let i = 0; i < filePaths.length; i += CONCURRENT_LIMIT) {
    const batch = filePaths.slice(i, i + CONCURRENT_LIMIT);
    const batchPromises = batch.map(
      async (filePath): Promise<MemoryFileContent> => {
        try {
          const content = await fs.readFile(filePath, 'utf-8');

          // Process imports in the content
          // （内容中の @import を処理する。）
          const processedResult = await processImports(
            content,
            path.dirname(filePath),
            {
              processedFiles: new Set([path.resolve(filePath)]),
              topLevelFiles,
              maxDepth: 5,
              currentDepth: 0,
              currentFile: path.resolve(filePath),
            },
            undefined,
            importFormat,
            {
              onFileImported: async (notification) => {
                const parentFilePath = notification.parentFilePath;
                await notifyInstructionsLoaded({
                  filePath: notification.filePath,
                  // Included files inherit the root instruction file's memory type.
                  // （取り込まれたファイルは、起点の指示ファイルのメモリ種別を引き継ぐ。）
                  memoryType: getMemoryType(filePath),
                  loadReason: 'include',
                  triggerFilePath: filePath,
                  parentFilePath,
                });
              },
            },
          );
          await notifyInstructionsLoaded({
            filePath,
            memoryType: getMemoryType(filePath),
            loadReason,
          });
          logger.debug(
            `Successfully read and processed imports: ${filePath} (Length: ${processedResult.content.length})`,
          );

          return { filePath, content: processedResult.content };
        } catch (error: unknown) {
          const isTestEnv =
            process.env['NODE_ENV'] === 'test' || process.env['VITEST'];
          if (!isTestEnv) {
            const message =
              error instanceof Error ? error.message : String(error);
            logger.warn(
              `Warning: Could not read ${getAllMemoryFilenames()} file at ${filePath}. Error: ${message}`,
            );
          }
          logger.debug(`Failed to read: ${filePath}`);
          return { filePath, content: null }; // Still include it with null content （content を null にして結果には含める）
        }
      },
    );

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        // This case shouldn't happen since we catch all errors above,
        // but handle it for completeness
        // （上ですべてのエラーを catch しているのでこのケースは起きないはずだが、網羅性のために扱う。）
        const error = result.reason;
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Unexpected error processing file: ${message}`);
      }
    }
  }

  return results;
}

/**
 * Renders a context file path for display: relative to the CWD when the
 * file is inside the CWD tree, otherwise a `~/...` shortcut when the file
 * lives under the user home (instead of a long `../../..` chain). Output
 * is sanitized because directory names are attacker-influenceable.
 *
 * 日本語
 * コンテキストファイルのパスを表示用に整形する: CWD 配下なら CWD からの相対パス、それ以外で
 * ユーザーのホーム配下なら（長い `../../..` の連鎖の代わりに）`~/...` の短縮表記にする。
 * ディレクトリ名は攻撃者が影響を与えうるため、出力はサニタイズ（ANSI エスケープや制御文字の除去）する。
 * 【補足】呼び出し元: 本ファイルの loadServerHierarchicalMemory()（contextFilePaths の生成）、
 * packages/cli/src/ui/commands/contextCommand.ts（/context コマンドの表示）。
 */
export function formatContextFileDisplayPath(
  filePath: string,
  currentWorkingDirectory: string,
  // Same home the loader used for discovery, so display and discovery agree.
  // （探索時に使ったのと同じホームを使い、表示と探索の結果を一致させる。）
  userHomePath = homedir(),
): string {
  if (!path.isAbsolute(filePath)) {
    return stripAnsiAndControl(filePath);
  }
  const relativePath = path.relative(currentWorkingDirectory, filePath);
  // isSubpath rejects real `..` segments (not mere `..`-prefixed names like
  // `..cfg`) and absolute relatives, which is what Windows cross-drive
  // targets produce. That arm is consciously untested: POSIX `path.relative`
  // never returns an absolute path and the fixtures share one volume.
  // （isSubpath は本物の `..` セグメント（`..cfg` のような `..` で始まる名前ではない）と、
  // 絶対パスになる相対パス（Windows でドライブをまたぐ場合に生じる）を拒否する。後者の分岐は
  // 意図的にテストしていない: POSIX の `path.relative` は絶対パスを返さず、テスト用フィクスチャは
  // 同じボリューム上にあるため。）
  if (!isSubpath(currentWorkingDirectory, filePath)) {
    const tildeified = tildeifyPath(filePath, userHomePath);
    if (tildeified !== filePath) {
      return stripAnsiAndControl(tildeified);
    }
  }
  return stripAnsiAndControl(relativePath);
}

// The attachment rule for the system prompt: only non-blank string content
// reaches it. Shared by concatenateInstructions and contextFilePaths so the
// "displayed = attached" property holds by construction.
// （システムプロンプトへの添付ルール: 空白以外の文字列内容を持つものだけが添付される。
// concatenateInstructions と contextFilePaths の両方でこの関数を共有し、
// 「表示されるもの = 添付されるもの」という性質が構造的に成り立つようにしている。）
function hasAttachedContent(item: MemoryFileContent): boolean {
  return typeof item.content === 'string' && item.content.trim().length > 0;
}

// 【補足】添付対象のファイル内容を、`--- Context from: <パス> ---` と
// `--- End of Context from: <パス> ---` のマーカーで囲んで連結する。この文字列がシステムプロンプトの
// ユーザー指示部分になり、/context コマンドはこのマーカーを行単位で解析する。
function concatenateInstructions(
  instructionContents: MemoryFileContent[],
  // CWD is needed to resolve relative paths for display markers
  // （表示用マーカーの相対パスを求めるために CWD が必要。）
  currentWorkingDirectoryForDisplay: string,
): string {
  return instructionContents
    .filter(hasAttachedContent)
    .map((item) => {
      const trimmedContent = (item.content as string).trim();
      // Sanitize the marker path: paths under attacker-influenceable
      // directory names could otherwise forge or hide entries in the
      // `/context` parser (newline/control chars break its line-oriented
      // markers), contradicting the sanitized announcement surface.
      // （マーカーのパスをサニタイズする: 攻撃者が影響を与えうるディレクトリ名の下にあるパスは、
      // そのままだと `/context` のパーサーで項目を偽造したり隠したりできてしまう（改行や制御文字が
      // 行単位のマーカーを壊す）。それはサニタイズ済みの告知表示と矛盾する。）
      const displayPath = stripAnsiAndControl(
        path.isAbsolute(item.filePath)
          ? path.relative(currentWorkingDirectoryForDisplay, item.filePath)
          : item.filePath,
      );
      return `--- Context from: ${displayPath} ---\n${trimmedContent}\n--- End of Context from: ${displayPath} ---`;
    })
    .join('\n\n');
}

// 【補足】loadServerHierarchicalMemory() の戻り値。memoryContent がシステムプロンプトに入る本文、
// fileCount は /memory 表示用の件数、contextFilePaths は起動時の「読み込んだファイル」告知用。
export interface LoadServerHierarchicalMemoryResponse {
  memoryContent: string;
  fileCount: number;
  /**
   * Display paths of the loaded context (memory) files: CWD-relative when
   * inside the CWD tree, `~/...` shortcuts for files under the user home.
   * Display-only — do not resolve them against the CWD.
   * Lets callers tell users which files were actually attached (see #5267).
   * Top-level files only: content pulled in via `@import` is inlined into
   * the importing file and is not listed separately.
   * Baseline rules (`.qwen/rules/`) are injected separately and deliberately
   * not listed here (see `ruleCount`).
   *
   * 日本語
   * 読み込んだコンテキスト（メモリ）ファイルの表示用パス: CWD 配下なら CWD からの相対パス、
   * ユーザーのホーム配下なら `~/...` 短縮表記。表示専用 — CWD を基準に解決しないこと。
   * 実際に添付されたファイルを呼び出し元がユーザーに伝えられるようにする（#5267 参照）。
   * トップレベルのファイルのみ: `@import` で取り込まれた内容は取り込み元ファイルに展開され、
   * 個別には列挙されない。基本ルール（`.qwen/rules/`）は別途挿入され、意図的にここには
   * 含めない（`ruleCount` を参照）。
   */
  contextFilePaths: string[];
  /** Number of baseline rules injected at session start. （セッション開始時に挿入した常時適用ルールの件数。） */
  ruleCount: number;
  /** Conditional rules (with `paths:`) for turn-level lazy injection. （ターンごとに必要になってから挿入する、`paths:` 付きの条件付きルール。） */
  conditionalRules: RuleFile[];
  /**
   * Extension rules dropped for having no `paths:`, by display path.
   *
   * Present only when at least one was dropped. An empty list and an absent
   * field mean the same thing to every consumer (Config reads it with `?? []`),
   * and omitting it keeps this response's shape — asserted whole with `toEqual`
   * in a dozen `memoryDiscovery` tests that have no opinion about extension
   * rules — unchanged for every session that has none.
   *
   * 日本語
   * `paths:` を持たないために除外された拡張機能ルールの一覧（表示用パス）。
   *
   * 1 件以上除外されたときだけ存在する。空配列とフィールドの不在は、どの利用側にとっても同じ意味
   * （Config は `?? []` で読む）。省略しておくことで、このレスポンスの形 — 拡張機能ルールに関心の
   * ない十数個の `memoryDiscovery` テストが `toEqual` で丸ごと検証している — を、該当のない
   * すべてのセッションで変えずに済む。
   */
  ignoredExtensionRules?: string[];
  /** Effective project root used for glob matching. （glob 照合に使う実効的なプロジェクトルート。） */
  projectRoot: string;
}

// 【補足】loadServerHierarchicalMemory() の追加オプション。
// - explicitOnly: 暗黙の探索（CWD からの上方向探索、グローバル、ルール）を行わず、指定ディレクトリ直下のみ読む。
// - loadReason: InstructionsLoaded 通知に載せる読み込み理由（既定 'session_start'）。
// - onInstructionsLoaded: ファイルを読み込むたびに呼ばれるコールバック（フック連携用）。
export interface LoadServerHierarchicalMemoryOptions {
  explicitOnly?: boolean;
  loadReason?: Exclude<InstructionLoadReason, 'include'>;
  /**
   * Active extensions' `rules/` directories. Arrives in the options object
   * rather than as a ninth positional parameter. Only conditional rules are
   * taken from them; see `loadRules`.
   *
   * 日本語
   * 有効な拡張機能の `rules/` ディレクトリ。9 番目の位置引数ではなくオプションオブジェクトで渡す。
   * そこからは条件付きルールだけが採用される。`loadRules` を参照。
   */
  extensionRuleSources?: readonly ExtensionRuleSource[];
  onInstructionsLoaded?: (
    notification: InstructionsLoadedNotification,
  ) => void | Promise<void>;
}

// 【補足】ファイルパスからメモリ種別（InstructionMemoryType）を判定する関数を作る（クロージャ）。
// 判定順: 拡張機能のファイル/ディレクトリ配下 → 'extension'、~/.qwen 配下 → 'user'、
// `<root>/.qwen/QWEN.local.md` → 'local'、プロジェクトルート配下 → 'project'、
// ホーム直下 → 'user'、それ以外 → 'project'。InstructionsLoaded 通知の memoryType に使われる。
function createMemoryTypeClassifier(
  userHomePath: string,
  foundRoot: string | null,
  extensionContextFilePaths: string[],
): (filePath: string) => InstructionMemoryType {
  const resolvedHome = path.resolve(userHomePath);
  const globalQwenDir = path.resolve(Storage.getGlobalQwenDir());
  const resolvedRoot = foundRoot ? path.resolve(foundRoot) : undefined;
  const extensionPaths = new Set(
    extensionContextFilePaths.map((filePath) => path.resolve(filePath)),
  );
  const extensionRoots = extensionContextFilePaths.map((filePath) =>
    path.dirname(path.resolve(filePath)),
  );

  return (filePath) => {
    const resolvedPath = path.resolve(filePath);

    if (
      extensionPaths.has(resolvedPath) ||
      extensionRoots.some((root) => isSubpath(root, resolvedPath))
    ) {
      return 'extension';
    }

    if (resolvedPath.startsWith(`${globalQwenDir}${path.sep}`)) {
      return 'user';
    }

    if (
      resolvedRoot &&
      resolvedPath === path.join(resolvedRoot, QWEN_DIR, LOCAL_CONTEXT_FILENAME)
    ) {
      return 'local';
    }

    if (resolvedRoot && isSubpath(resolvedRoot, resolvedPath)) {
      return 'project';
    }

    if (path.dirname(resolvedPath) === resolvedHome) {
      return 'user';
    }

    return 'project';
  };
}

/**
 * Loads hierarchical QWEN.md files and concatenates their content.
 * Also loads path-based context rules from `.qwen/rules/` directories.
 * This function is intended for use by the server.
 *
 * 日本語
 * 階層的な QWEN.md ファイルを読み込み、内容を連結する。
 * `.qwen/rules/` ディレクトリからパスベースのコンテキストルールも読み込む。
 * この関数はサーバー（core 側）から使うことを想定している。
 *
 * 【補足】処理の流れ:
 *   1. getMemoryFilePathsInternal() で候補パスを集める。
 *   2. プロジェクトルートが見つかり、信頼済みなら `.qwen/QWEN.local.md` を末尾に追加する。
 *   3. dedupeByCanonicalIdentity() で実体が同じファイルを除く。
 *   4. readMemoryFiles() で読み込み・@import 展開し、concatenateInstructions() で連結する。
 *   5. loadRules() でルールを読み込み、基本ルールを本文の後ろに連結する。
 *   条件付きルール（`paths:` 付き）は conditionalRules として返し、対象ファイルに触れたターンで
 *   遅延挿入される。
 *
 * @param contextRuleExcludes - Glob patterns to skip when loading rules. （ルール読み込み時にスキップする glob パターン）
 */
export async function loadServerHierarchicalMemory(
  currentWorkingDirectory: string,
  includeDirectoriesToReadMemory: readonly string[],
  fileService: FileDiscoveryService,
  extensionContextFilePaths: string[] = [],
  folderTrust: boolean,
  importFormat: 'flat' | 'tree' = 'tree',
  contextRuleExcludes: string[] = [],
  options: LoadServerHierarchicalMemoryOptions = {},
): Promise<LoadServerHierarchicalMemoryResponse> {
  logger.debug(
    `Loading server hierarchical memory for CWD: ${currentWorkingDirectory} (importFormat: ${importFormat})`,
  );
  const implicitDiscoveryEnabled = !options.explicitOnly;

  // For the server, homedir() refers to the server process's home.
  // This is consistent with how MemoryTool already finds the global path.
  // （サーバーでは homedir() はサーバープロセスのホームを指す。MemoryTool がグローバルパスを
  // 見つける方法とも一致している。）
  const userHomePath = homedir();
  const filePaths = await getMemoryFilePathsInternal(
    currentWorkingDirectory,
    includeDirectoriesToReadMemory,
    userHomePath,
    fileService,
    extensionContextFilePaths,
    folderTrust,
    implicitDiscoveryEnabled,
  );

  // Resolve project root once — needed both for the QWEN.local.md slot
  // (below) and for rules discovery (further down).
  // （プロジェクトルートを一度だけ解決する — 下の QWEN.local.md の枠と、さらに下のルール探索の
  // 両方で必要になる。）
  const resolvedCwd = path.resolve(currentWorkingDirectory);
  const foundRoot = await findProjectRoot(resolvedCwd);
  const effectiveRoot = foundRoot ?? resolvedCwd;

  // Append the per-developer local context file slot:
  // `<projectRoot>/.qwen/QWEN.local.md`. Loaded after all hierarchical
  // QWEN.md / AGENTS.md files so local instructions can supplement or
  // override shared ones. Same trust + explicit-only gating as the rest
  // of the project-level discovery.
  //
  // Requires a real project root (`foundRoot`, not the `resolvedCwd`
  // fallback). Without that gate, two failure modes appear:
  //   * Deep cwd in a non-git workspace turns the slot into a per-cwd
  //     file, breaking the "single fixed slot" invariant.
  //   * `cwd === homedir` resolves the slot path to `~/.qwen/QWEN.local.md`,
  //     colliding with the global Qwen directory.
  //
  // 日本語
  // 開発者個人用のローカルコンテキストファイルの枠 `<projectRoot>/.qwen/QWEN.local.md` を追加する。
  // 階層的な QWEN.md / AGENTS.md をすべて読んだ後に読み込むので、ローカルの指示で共有の指示を
  // 補足・上書きできる。プロジェクトレベルの他の探索と同じく、信頼と explicit-only による制御を受ける。
  //
  // 本物のプロジェクトルート（`resolvedCwd` へのフォールバックではなく `foundRoot`）が必要。
  // この条件が無いと 2 つの不具合が起きる:
  //   * git 管理外のワークスペースで深い CWD にいると、枠が CWD ごとのファイルになり、
  //     「固定の単一の枠」という不変条件が崩れる。
  //   * `cwd === homedir` のとき枠のパスが `~/.qwen/QWEN.local.md` になり、グローバルな
  //     Qwen ディレクトリと衝突する。
  if (implicitDiscoveryEnabled && folderTrust && foundRoot) {
    const localContextPath = path.join(
      foundRoot,
      QWEN_DIR,
      LOCAL_CONTEXT_FILENAME,
    );
    try {
      await fs.access(localContextPath, fsSync.constants.R_OK);
      if (!filePaths.includes(localContextPath)) {
        filePaths.push(localContextPath);
        logger.debug(
          `Found readable local ${LOCAL_CONTEXT_FILENAME}: ${localContextPath}`,
        );
      }
    } catch {
      // Not found, which is the common case — silently skip.
      // （見つからない。これが一般的なケースなので黙ってスキップする。）
    }
  }

  // One physical file may be discovered through several lexical paths
  // (a workspace symlink aliasing an ancestor QWEN.md, an extension path
  // that duplicates a scanned path). Dedupe by canonical identity so the
  // file's content reaches the system prompt exactly once (#9597).
  // （1 つの物理ファイルが複数の字面パスで発見されることがある（祖先の QWEN.md の別名となる
  // ワークスペースのシンボリックリンク、走査済みパスと重複する拡張機能のパスなど）。正規の同一性で
  // 重複排除し、そのファイルの内容がシステムプロンプトにちょうど 1 回だけ入るようにする（#9597）。）
  const { filePaths: dedupedFilePaths, topLevelFiles } =
    await dedupeByCanonicalIdentity(filePaths);

  let combinedInstructions = '';
  let fileCount = 0;
  let contextFilePaths: string[] = [];

  if (dedupedFilePaths.length > 0) {
    const loadReason = options.loadReason ?? 'session_start';
    const contentsWithPaths = await readMemoryFiles(
      dedupedFilePaths,
      topLevelFiles,
      importFormat,
      createMemoryTypeClassifier(
        userHomePath,
        foundRoot,
        extensionContextFilePaths,
      ),
      options.onInstructionsLoaded,
      loadReason,
    );
    // Pass CWD for relative path display in concatenated content
    // （連結内容での相対パス表示のために CWD を渡す。）
    combinedInstructions = concatenateInstructions(
      contentsWithPaths,
      currentWorkingDirectory,
    );

    // Only count files that match configured memory filenames (e.g., QWEN.md),
    // excluding system context files like output-language.md. Note: this is
    // intentionally different from contextFilePaths below, which is
    // content-based and includes non-memory-named files. The two surfaces
    // (/memory count vs announcement list) may differ; aligning them at
    // the display site is deferred as a follow-up.
    // （設定されたメモリファイル名（例: QWEN.md）に一致するファイルだけを数え、output-language.md の
    // ようなシステム用コンテキストファイルは除く。注意: これは下の contextFilePaths とは意図的に
    // 異なる。contextFilePaths は内容ベースで、メモリ名でないファイルも含む。2 つの表示面
    // （/memory の件数と告知リスト）は食い違う可能性があり、表示側で揃える対応は後回しにしている。）
    const memoryFilenames = new Set([
      ...getAllMemoryFilenames(),
      LOCAL_CONTEXT_FILENAME,
    ]);
    const memoryItems = contentsWithPaths.filter((item) =>
      memoryFilenames.has(path.basename(item.filePath)),
    );
    fileCount = memoryItems.length;
    // Announce every top-level file whose content actually reached the
    // system prompt (see hasAttachedContent) — not just memory-named files —
    // so the list matches what concatenateInstructions attached. Files
    // pulled in via @import are inlined into their importer's content and
    // are not listed separately.
    // （内容が実際にシステムプロンプトに届いたトップレベルのファイル（hasAttachedContent 参照）を
    // すべて告知する — メモリ名のファイルに限らない — ことで、一覧が concatenateInstructions の
    // 添付内容と一致するようにする。@import で取り込まれたファイルは取り込み元の内容に展開され、
    // 個別には列挙されない。）
    contextFilePaths = contentsWithPaths
      .filter(hasAttachedContent)
      .map((item) =>
        formatContextFileDisplayPath(
          item.filePath,
          currentWorkingDirectory,
          userHomePath,
        ),
      );
  }

  // Load path-based context rules from .qwen/rules/ directories.
  // （.qwen/rules/ ディレクトリからパスベースのコンテキストルールを読み込む。explicitOnly なら空。）
  const {
    content: rulesContent,
    ruleCount,
    conditionalRules,
    ignoredExtensionRules,
  } = options.explicitOnly
    ? {
        content: '',
        ruleCount: 0,
        conditionalRules: [],
        ignoredExtensionRules: [],
      }
    : await loadRules(
        effectiveRoot,
        folderTrust,
        contextRuleExcludes,
        options.extensionRuleSources ?? [],
      );

  // Baseline rules go into the system prompt
  // （基本ルールはシステムプロンプトに入れる。）
  let memoryContent = combinedInstructions;
  if (rulesContent) {
    memoryContent = memoryContent
      ? `${memoryContent}\n\n${rulesContent}`
      : rulesContent;
  }

  if (!memoryContent && dedupedFilePaths.length === 0 && ruleCount === 0) {
    logger.debug('No QWEN.md files or rules found.');
  }

  return {
    memoryContent,
    fileCount,
    contextFilePaths,
    ruleCount,
    conditionalRules,
    // See the field's doc comment: reported only when something was dropped.
    // （フィールドの doc コメント参照: 何か除外されたときだけ報告する。）
    ...(ignoredExtensionRules.length > 0 ? { ignoredExtensionRules } : {}),
    projectRoot: effectiveRoot,
  };
}

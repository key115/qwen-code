/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース内のファイル（またはディレクトリ配下の全ファイル）を読み込み、
// LLM に送る Part の配列に変換する。ワークスペース外の絶対パスは拒否し、.gitignore / .qwenignore で
// 除外されたファイルはスキップする。
// 主な呼び出し元: packages/cli/src/services/prompt-processors/atFileProcessor.ts（カスタムコマンド内の
// `@{path}` 展開）、packages/cli/src/ui/commands/learn-command.ts。

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { glob } from 'glob';
import type { PartUnion } from '@google/genai';
import { processSingleFileContent } from './fileUtils.js';
import type { Config } from '../config/config.js';

/**
 * Reads the content of a file or recursively expands a directory from
 * within the workspace, returning content suitable for LLM input.
 *
 *
 * 日本語
 * ワークスペース内のファイルの内容を読むか、ディレクトリを再帰的に展開し、LLM 入力に適した内容を返す。
 * 【補足】相対パスはワークスペースの各ディレクトリを順に探し、最初に存在したものを使う。
 * ディレクトリの場合は「--- Start of content for directory ---」等の区切りテキストで各ファイルを挟む。
 *
 * @param pathStr The path to read (can be absolute or relative).（読むパス。絶対・相対どちらも可）
 * @param config The application configuration, providing workspace context and services.（ワークスペース情報やサービスを提供するアプリ設定）
 * @returns A promise that resolves to an array of PartUnion (string | Part).（PartUnion（string | Part）の配列に解決される Promise）
 * @throws An error if the path is not found or is outside the workspace.（パスが見つからない、またはワークスペース外の場合のエラー）
 */
export async function readPathFromWorkspace(
  pathStr: string,
  config: Config,
): Promise<PartUnion[]> {
  const workspace = config.getWorkspaceContext();
  const fileService = config.getFileService();
  let absolutePath: string | null = null;

  if (path.isAbsolute(pathStr)) {
    // 【補足】セキュリティ上、ワークスペース外の任意ファイルを LLM に送らないよう拒否する。
    if (!workspace.isPathWithinWorkspace(pathStr)) {
      throw new Error(
        `Absolute path is outside of the allowed workspace: ${pathStr}`,
      );
    }
    absolutePath = pathStr;
  } else {
    // Prioritized search for relative paths.
    // 相対パスは優先順位付きで探索する。
    const searchDirs = workspace.getDirectories();
    for (const dir of searchDirs) {
      const potentialPath = path.resolve(dir, pathStr);
      try {
        await fs.access(potentialPath);
        absolutePath = potentialPath;
        break; // Found the first match. （最初に見つかったもので確定）
      } catch {
        // Not found, continue to the next directory.
        // 見つからなければ次のディレクトリへ。
      }
    }
  }

  if (!absolutePath) {
    throw new Error(`Path not found in workspace: ${pathStr}`);
  }

  const stats = await fs.stat(absolutePath);
  if (stats.isDirectory()) {
    const allParts: PartUnion[] = [];
    allParts.push({
      text: `--- Start of content for directory: ${pathStr} ---\n`,
    });

    // Use glob to recursively find all files within the directory.
    // glob でディレクトリ内の全ファイルを再帰的に探す。
    const files = await glob('**/*', {
      cwd: absolutePath,
      nodir: true, // We only want files （ファイルだけが欲しい）
      dot: true, // Include dotfiles （ドットファイルも含める）
      absolute: true,
    });

    // 【補足】ignore 判定はプロジェクトルート（targetDir）基準の相対パスで行うため、一度相対化してから
    // フィルタし、再び絶対パスへ戻している。
    const relativeFiles = files.map((p) =>
      path.relative(config.getTargetDir(), p),
    );
    const filteringOptions = config.getFileFilteringOptions();
    const filteredFiles = fileService.filterFiles(relativeFiles, {
      respectGitIgnore: filteringOptions.respectGitIgnore,
      respectQwenIgnore: filteringOptions.respectQwenIgnore,
    });
    const finalFiles = filteredFiles.map((p) =>
      path.resolve(config.getTargetDir(), p),
    );

    for (const filePath of finalFiles) {
      const relativePathForDisplay = path.relative(absolutePath, filePath);
      allParts.push({ text: `--- ${relativePathForDisplay} ---\n` });
      // `@`-attached reads reference large PDFs (guidance without a failed
      // read), matching the readManyFiles `@` path.
      // `@` 添付による読み込みでは、大きな PDF は参照扱いにする（読み込み失敗にせず案内を返す）。
      // readManyFiles の `@` 経路と同じ挙動。
      const result = await processSingleFileContent(filePath, config, {
        largePdfBehavior: 'reference',
      });
      if (Array.isArray(result.llmContent)) {
        allParts.push(...result.llmContent);
      } else {
        allParts.push(result.llmContent);
      }
      allParts.push({ text: '\n' }); // Add a newline for separation （区切りの改行を追加）
    }

    allParts.push({ text: `--- End of content for directory: ${pathStr} ---` });
    return allParts;
  } else {
    // It's a single file, check if it's ignored.
    // 単一ファイルなので、無視対象かどうかを確認する。
    const relativePath = path.relative(config.getTargetDir(), absolutePath);
    const singleFileFilteringOptions = config.getFileFilteringOptions();
    const filtered = fileService.filterFiles([relativePath], {
      respectGitIgnore: singleFileFilteringOptions.respectGitIgnore,
      respectQwenIgnore: singleFileFilteringOptions.respectQwenIgnore,
    });

    if (filtered.length === 0) {
      // File is ignored, return empty array to silently skip.
      // 無視対象なら空配列を返して黙ってスキップする。
      return [];
    }

    // It's a single file, process it directly.
    // 単一ファイルなので直接処理する。
    // 【補足】processSingleFileContent（./fileUtils.ts）がテキスト・画像・PDF 等の種類を判定し、
    // LLM に渡せる形（テキストまたは inlineData の Part）に変換する。
    const result = await processSingleFileContent(absolutePath, config, {
      largePdfBehavior: 'reference',
    });
    return Array.isArray(result.llmContent)
      ? result.llmContent
      : [result.llmContent];
  }
}

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テキストファイルの読み書きを抽象化するインターフェースと、
// Node.js 標準の fs を使う既定実装を定義する。
// 抽象化している理由: ACP（Agent Client Protocol）経由で IDE などから起動された場合、
// ファイルの読み書きをローカル fs ではなく接続先クライアント（エディタ側のバッファ等）に委譲したいため。
// その代替実装が packages/harness/cli/src/acp/fileSystemService.ts にあり、
// Config（packages/harness/core/src/config/config.ts）が保持する実装をツール群が使う。

import fs from 'node:fs/promises';

/**
 * Interface for file system operations that may be delegated to different implementations
 *
 * 日本語
 * 異なる実装に処理を委譲できるファイルシステム操作のインターフェース。
 */
export interface FileSystemService {
  /**
   * Read text content from a file
   *
   * 日本語
   * ファイルのテキスト内容を読み込む。
   *
   * @param filePath - The path to the file to read（読み込むファイルのパス）
   * @returns The file content as a string（ファイル内容の文字列）
   */
  readTextFile(filePath: string): Promise<string>;

  /**
   * Write text content to a file
   *
   * 日本語
   * ファイルにテキスト内容を書き込む。
   *
   * @param filePath - The path to the file to write（書き込み先ファイルのパス）
   * @param content - The content to write（書き込む内容）
   */
  writeTextFile(filePath: string, content: string): Promise<void>;
}

/**
 * Standard file system implementation
 *
 * 日本語
 * 標準のファイルシステム実装（Node.js の fs/promises を直接使う）。
 * 【補足】文字コードは常に UTF-8 固定。writeFile は既存ファイルを上書きする。
 */
export class StandardFileSystemService implements FileSystemService {
  async readTextFile(filePath: string): Promise<string> {
    return fs.readFile(filePath, 'utf-8');
  }

  async writeTextFile(filePath: string, content: string): Promise<void> {
    await fs.writeFile(filePath, content, 'utf-8');
  }
}

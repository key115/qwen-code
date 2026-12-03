/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

// 【補足】このファイルの役割: AppendChannel（append-channel.ts）が transcript ファイルの作成・追記・削除に
// 使うファイル操作を抽象化したインターフェースと、Node.js の fs/promises による既定実装。
// テストでは偽のファイルシステムを AppendChannelOptions.fileSystem / WriterCoordinatorOptions.fileSystem
// 経由で注入し、I/O 失敗（ディスクフルなど）を再現できるようにしている。
// mkdir: 親ディレクトリ作成（recursive 必須、mode はパーミッション）。
// open: ファイルハンドルを開く（'r' 読み取り、'a+' 追記+読み取り、'wx' 新規作成専用など）。
// appendFile: バイト列を末尾に追記する。rm: ファイル削除（force=true なら存在しなくてもエラーにしない）。
export interface TranscriptFileSystem {
  mkdir(
    directoryPath: string,
    options: { recursive: true; mode: number },
  ): Promise<unknown>;
  open(filePath: string, flags: string, mode?: number): Promise<FileHandle>;
  appendFile(
    filePath: string,
    data: Uint8Array,
    options: { mode: number },
  ): Promise<void>;
  rm(filePath: string, options: { force: boolean }): Promise<void>;
}

// 【補足】本番用の実装。各メソッドは node:fs/promises の同名関数へそのまま委譲するだけ。
export const nodeTranscriptFileSystem: TranscriptFileSystem = {
  mkdir: (directoryPath, options) => fs.mkdir(directoryPath, options),
  open: (filePath, flags, mode) => fs.open(filePath, flags, mode),
  appendFile: (filePath, data, options) =>
    fs.appendFile(filePath, data, options),
  rm: (filePath, options) => fs.rm(filePath, options),
};

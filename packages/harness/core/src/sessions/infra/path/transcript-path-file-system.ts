/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パス正規化（transcript-path-canonicalizer.ts）が必要とする
// ファイルシステム操作（realpath だけ）を抽象化したインターフェース。
// 本番では node:fs/promises の realpath、テストではモックを注入でき、実ディスクに依存せず検証できる。
// WriterCoordinatorOptions.fileSystem 経由で差し替えられる。
// realpath: シンボリックリンクを解決した実パスを返す。存在しない場合は code='ENOENT' のエラーを投げる想定。
export interface TranscriptPathFileSystem {
  realpath(path: string): Promise<string>;
}

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Keys are stored normalized so the same project resolves consistently. On
 * Windows, paths are case-insensitive but the entry points that produce a
 * project root disagree on casing: the CLI keeps `process.cwd()` as typed
 * (`D:\project`) while IDE integrations hand over VS Code's
 * `workspaceFolders[0].uri.fsPath`, which lowercases the drive letter
 * (`d:\project`). Fold case on win32 — same convention as
 * `getProjectHash()`/`sanitizeCwd()`. See issue #9775.
 *
 * 日本語
 * 同じプロジェクトが一貫して同じキーに解決されるよう、正規化した値を保存する。
 * Windows のパスは大文字と小文字を区別しないが、プロジェクトルートを渡す経路によって表記が異なる。
 * CLI の `process.cwd()` は入力した表記（`D:\project`）を保持し、VS Code の `workspaceFolders[0].uri.fsPath` はドライブ文字を小文字（`d:\project`）にする。
 * このため win32 では `getProjectHash()` と `sanitizeCwd()` と同じく、大文字と小文字をそろえる。issue #9775 を参照。
 */
export function normalizeProjectRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  return os.platform() === 'win32' ? resolved.toLowerCase() : resolved;
}

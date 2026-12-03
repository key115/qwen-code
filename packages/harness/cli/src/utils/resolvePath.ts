/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { homedir } from '@qwen-code/core';

// 【補足】このファイルの役割: ユーザーが入力したパスのホームディレクトリ表記を展開し、正規化する。
// 主な呼び出し元: config/config.ts、ui/commands/addDirCommand.tsx、utils/directoryCompletions.ts。
// 例: "~/work" → "/home/user/work"、"%USERPROFILE%\\docs"（Windows 表記、大文字小文字は無視）→ ホーム + "\\docs"。
// "~user/..." のような他ユーザーのホーム表記には対応しない。空文字なら空文字を返す。
// 最後の path.normalize() で "a/./b/../c" → "a/c" のように冗長な部分を整理する（絶対パス化はしない）。
export function resolvePath(p: string): string {
  if (!p) {
    return '';
  }
  let expandedPath = p;
  if (p.toLowerCase().startsWith('%userprofile%')) {
    expandedPath = homedir() + p.substring('%userprofile%'.length);
  } else if (p === '~' || p.startsWith('~/')) {
    expandedPath = homedir() + p.substring(1);
  }
  return path.normalize(expandedPath);
}

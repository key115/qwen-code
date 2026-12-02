/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Node.js 標準モジュール `fs/promises` の手動モック（manual mock）。
// Vitest では `__mocks__/` 配下に置いたファイルが、テスト内で `vi.mock('fs/promises')` を
// 引数（ファクトリ）なしで呼んだときの差し替え先になる（Java の Mockito とは違い、
// モジュール単位で import 先そのものを置き換える仕組み）。
// 主な利用元: src/skills/skill-manager.test.ts、src/subagents/subagent-manager.test.ts、
// src/services/fileSystemService.test.ts、src/tools/todoWrite.test.ts など。
// readFile だけをモック関数（vi.fn）にし、それ以外の関数は本物の実装をそのまま再エクスポートする。

import { vi } from 'vitest';
import * as actualFsPromises from 'node:fs/promises';

const readFileMock = vi.fn();

// Export a control object so tests can access and manipulate the mock
// テストからモックを参照・操作できるよう、制御用オブジェクトをエクスポートする。
export const mockControl = {
  mockReadFile: readFileMock,
};

// Export all other functions from the actual fs/promises module
// それ以外の関数は本物の fs/promises モジュールのものをそのままエクスポートする。
// 【補足】分割代入（destructuring）で取り出した値を `export const` で公開している。
// ここに列挙されていない関数（例: readFile 以外で未列挙のもの）はこのモック経由では import できない点に注意。
export const {
  access,
  appendFile,
  chmod,
  chown,
  copyFile,
  cp,
  lchmod,
  lchown,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
  rm,
  stat,
  symlink,
  truncate,
  unlink,
  utimes,
  watch,
  writeFile,
} = actualFsPromises;

// Override readFile with our mock
// readFile だけはモック関数で上書きする。
// 【補足】テスト側は `vi.mocked(fs.readFile).mockResolvedValue(...)` などで戻り値を制御する。
export const readFile = readFileMock;

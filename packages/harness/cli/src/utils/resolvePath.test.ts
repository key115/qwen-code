/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolvePath } from './resolvePath.js';

// 【補足】このファイルの役割: resolvePath()（./resolvePath.ts）の単体テスト。
// resolvePath() はユーザーが入力したパスの `~` や `%USERPROFILE%`（Windows 形式）を
// ホームディレクトリに展開し、正規化（normalize）する関数。
// packages/harness/cli/src/config/config.ts（--include-directories の解決）や
// ui/commands/addDirCommand.tsx（/directory add コマンド）から呼ばれる。
// ホームディレクトリは実行環境ごとに異なるため、os.homedir() をモックして '/home/user' に固定する。
// core の homedir() も同じモックを返すように差し替え、どちらを使っても結果が一致するようにしている。

vi.mock('node:os', () => ({
  homedir: vi.fn(),
}));

vi.mock('@qwen-code/core', () => ({
  homedir: () => os.homedir(),
}));

describe('resolvePath', () => {
  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue('/home/user');
  });

  // 【補足】it.each は JUnit の @ParameterizedTest に相当し、[入力, 期待値] の組ごとにテストを実行する。
  // 空文字、絶対パス、~、~ 単体、%userprofile%（大文字小文字どちらも）を網羅する。
  it.each([
    ['', ''],
    ['/foo/bar', path.normalize('/foo/bar')],
    ['~/foo', path.join('/home/user', 'foo')],
    ['~', path.normalize('/home/user')],
    ['%userprofile%/foo', path.join('/home/user', 'foo')],
    ['%USERPROFILE%/foo', path.join('/home/user', 'foo')],
  ])('resolvePath(%s) should return %s', (input, expected) => {
    expect(resolvePath(input)).toBe(expected);
  });

  // 【補足】`//` や `..` を含むパスが正規化されることを確認する。
  it('should handle path normalization', () => {
    expect(resolvePath('/foo//bar/../baz')).toBe(path.normalize('/foo/baz'));
  });
});

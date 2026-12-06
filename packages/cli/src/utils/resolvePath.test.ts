/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolvePath } from './resolvePath.js';

// 【補足】このファイルの役割: resolvePath.ts の resolvePath() の単体テスト。
// resolvePath() はユーザーが設定や引数に書いたパスの `~`（ホームディレクトリ）や
// Windows の `%USERPROFILE%` を展開し、path.normalize で `..` などを整理する関数。
// 絶対パスへの解決（カレントディレクトリとの結合）はしない点に注意。
// 期待値を os.homedir() / path.join から組み立てているので、OS に依存せず通る。
// 【推測】設定ファイルのパス項目や CLI 引数のパス解釈に使われる。

describe('resolvePath', () => {
  it('returns an empty string unchanged', () => {
    expect(resolvePath('')).toBe('');
  });

  it('expands bare tilde to the home directory', () => {
    expect(resolvePath('~')).toBe(path.normalize(os.homedir()));
  });

  it('expands POSIX-style tilde paths', () => {
    expect(resolvePath('~/schemas/input.json')).toBe(
      path.join(os.homedir(), 'schemas', 'input.json'),
    );
  });

  // 【補足】`~/` の末尾スラッシュが残る既存の挙動を変えていないことを固定する回帰テスト。
  it('keeps the existing POSIX-style trailing separator behavior', () => {
    expect(resolvePath('~/')).toBe(path.normalize(`${os.homedir()}/`));
  });

  it('expands Windows-style tilde paths', () => {
    expect(resolvePath('~\\schemas\\input.json')).toBe(
      path.join(os.homedir(), 'schemas', 'input.json'),
    );
  });

  it('expands USERPROFILE references case-insensitively', () => {
    expect(resolvePath('%USERPROFILE%\\schemas\\input.json')).toBe(
      path.join(os.homedir(), 'schemas', 'input.json'),
    );
  });

  // 【補足】相対パスは `..` を畳むだけで、カレントディレクトリ基準の絶対パスにはしないことを確認する。
  it('normalizes relative paths without resolving them', () => {
    expect(resolvePath('nested/../schema.json')).toBe(
      path.normalize('schema.json'),
    );
  });
});

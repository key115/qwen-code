/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import * as path from 'node:path';
import { resolvePathFromEnv } from './utils.js';

// 【補足】このファイルの役割: utils.ts の resolvePathFromEnv() の単体テスト。
// resolvePathFromEnv() は環境変数の値を「ON/OFF スイッチ」または「ファイルパス」として解釈する関数で、
// 同じファイルの maybeWriteSystemMd()（QWEN_WRITE_SYSTEM_MD で組み立て済みシステムプロンプトを
// デバッグ用にファイルへ書き出す機能）から呼ばれる。戻り値の意味:
// - isSwitch: '0' / 'false' / '1' / 'true'（大文字小文字・前後空白は無視）ならスイッチ指定
// - value: スイッチなら小文字化した値、パスなら絶対パス、未指定・解決失敗なら null
// - isDisabled: スイッチで無効（'0' / 'false'）が指定された
//
// 【補足】ホームディレクトリ取得（homedir）を '/mock/home' に固定するモック。
// 実行環境のホームディレクトリに依存せず、~ の展開結果を検証できるようにする。
vi.mock('../utils/paths.js', () => ({
  homedir: vi.fn().mockReturnValue('/mock/home'),
}));

// 【補足】ログ出力をモック化し、ホームディレクトリ取得失敗時の警告ログでテスト出力を汚さないようにする。
vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    warn: vi.fn(),
  },
}));

describe('resolvePathFromEnv', () => {
  // 【補足】以下 3 件: 未設定・空文字・空白のみは「指定なし」（value: null）として扱う。
  it('should return default values for undefined input', () => {
    const result = resolvePathFromEnv(undefined);
    expect(result).toEqual({
      isSwitch: false,
      value: null,
      isDisabled: false,
    });
  });

  it('should return default values for empty string input', () => {
    const result = resolvePathFromEnv('');
    expect(result).toEqual({
      isSwitch: false,
      value: null,
      isDisabled: false,
    });
  });

  it('should return default values for whitespace-only input', () => {
    const result = resolvePathFromEnv('   ');
    expect(result).toEqual({
      isSwitch: false,
      value: null,
      isDisabled: false,
    });
  });

  // 【補足】以下 6 件: スイッチ値の解釈。true/1 は有効、false/0 は無効。
  // 大文字は小文字に正規化して value に入り、前後の空白は取り除いてから判定する。
  it('should recognize "true" as an enabled switch', () => {
    const result = resolvePathFromEnv('true');
    expect(result).toEqual({
      isSwitch: true,
      value: 'true',
      isDisabled: false,
    });
  });

  it('should recognize "1" as an enabled switch', () => {
    const result = resolvePathFromEnv('1');
    expect(result).toEqual({
      isSwitch: true,
      value: '1',
      isDisabled: false,
    });
  });

  it('should recognize "false" as a disabled switch', () => {
    const result = resolvePathFromEnv('false');
    expect(result).toEqual({
      isSwitch: true,
      value: 'false',
      isDisabled: true,
    });
  });

  it('should recognize "0" as a disabled switch', () => {
    const result = resolvePathFromEnv('0');
    expect(result).toEqual({
      isSwitch: true,
      value: '0',
      isDisabled: true,
    });
  });

  it('should handle case-insensitive switch values', () => {
    const result = resolvePathFromEnv('TRUE');
    expect(result).toEqual({
      isSwitch: true,
      value: 'true',
      isDisabled: false,
    });
  });

  it('should handle case-insensitive FALSE', () => {
    const result = resolvePathFromEnv('FALSE');
    expect(result).toEqual({
      isSwitch: true,
      value: 'false',
      isDisabled: true,
    });
  });

  it('should trim whitespace before evaluating switch values', () => {
    const result = resolvePathFromEnv('  true  ');
    expect(result).toEqual({
      isSwitch: true,
      value: 'true',
      isDisabled: false,
    });
  });

  // 【補足】スイッチ値以外はパスとして扱い、絶対パスに解決して返す。
  it('should resolve a regular path', () => {
    const p = path.resolve('/some/absolute/path');
    const result = resolvePathFromEnv(p);
    expect(result.isSwitch).toBe(false);
    expect(result.value).toBe(p);
    expect(result.isDisabled).toBe(false);
  });

  // 【補足】'~/...' と '~' はホームディレクトリに展開する（シェルの ~ 展開と同じ考え方。Node.js は自動では展開しない）。
  // path.normalize で OS ごとの区切り文字の違い（Windows の \）を吸収して比較している。
  it('should resolve a tilde path to the home directory', () => {
    const result = resolvePathFromEnv('~/my/custom/path');
    expect(result.isSwitch).toBe(false);
    expect(result.value).toContain(path.normalize('/mock/home'));
    expect(result.value).toContain(path.normalize('my/custom/path'));
    expect(result.isDisabled).toBe(false);
  });

  it('should resolve a bare tilde to the home directory', () => {
    const result = resolvePathFromEnv('~');
    expect(result.isSwitch).toBe(false);
    expect(result.value).toBe(path.resolve('/mock/home'));
    expect(result.isDisabled).toBe(false);
  });

  // 【補足】ホームディレクトリの取得が例外を投げても、例外を伝播させず「指定なし」として扱うこと。
  // デバッグ用機能のために本処理（プロンプト組み立て）を失敗させないため。
  // mockImplementationOnce() は次の 1 回の呼び出しだけ挙動を差し替える。
  it('should handle home directory resolution failure gracefully', async () => {
    const { homedir } = await import('../utils/paths.js');
    vi.mocked(homedir).mockImplementationOnce(() => {
      throw new Error('No home directory');
    });

    const result = resolvePathFromEnv('~/some/path');
    expect(result).toEqual({
      isSwitch: false,
      value: null,
      isDisabled: false,
    });
  });
});

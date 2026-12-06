/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

// 【補足】このファイルの役割: リリース用スクリプト（scripts/get-release-version.js、
// scripts/generate-changelog.js など）が共有するユーティリティ scripts/lib/release-helpers.js の
// ユニットテスト。対象は、コマンドライン引数の解析（getArgs）、JSON 読み込み（readJson）、
// バージョン形式の検証（validateVersion）、「GitHub Release が無い」という想定内エラーの判定
// （isExpectedMissingGitHubRelease）。
// 【補足】vi.mock('node:fs') でモジュール全体を自動モック（全関数が何もしない偽物）に置き換える。
// vitest は vi.mock を import より前に巻き上げて（hoist）実行するので、上の readFileSync も、
// release-helpers.js 内部で使われる readFileSync もモックになる。実ファイルを読まずに済む。
vi.mock('node:fs');

import {
  getArgs,
  readJson,
  validateVersion,
  isExpectedMissingGitHubRelease,
} from '../lib/release-helpers.js';

// 【補足】getArgs は process.argv（グローバル）を直接読むため、各テストで argv を差し替え、
// afterEach で元に戻して他のテストへ影響しないようにしている。`--key=value` は文字列、
// `--flag` は true になり、`--` で始まらない引数は無視される。
describe('getArgs', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    process.argv = ['node', 'script.js'];
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  it('parses --key=value arguments', () => {
    process.argv = ['node', 'script.js', '--type=nightly', '--channel=preview'];
    expect(getArgs()).toEqual({ type: 'nightly', channel: 'preview' });
  });

  it('sets boolean true for flags without a value', () => {
    process.argv = ['node', 'script.js', '--dry-run', '--verbose'];
    expect(getArgs()).toEqual({ 'dry-run': true, verbose: true });
  });

  it('ignores arguments that do not start with --', () => {
    process.argv = ['node', 'script.js', 'positional', '-short', '--valid=1'];
    expect(getArgs()).toEqual({ valid: '1' });
  });

  it('preserves equals signs in argument values', () => {
    process.argv = ['node', 'script.js', '--message=hello=world'];
    expect(getArgs()).toEqual({ message: 'hello=world' });
  });

  it('returns an empty object when there are no arguments', () => {
    process.argv = ['node', 'script.js'];
    expect(getArgs()).toEqual({});
  });
});

// 【補足】readJson: readFileSync のモックが返す文字列を JSON.parse すること、'utf-8' 指定で
// 読むこと、読み込みエラーを握りつぶさずそのまま投げることを確認する。
// resetAllMocks で前のテストが設定した戻り値・実装を毎回消す。
describe('readJson', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('reads and parses a JSON file', () => {
    vi.mocked(readFileSync).mockReturnValue('{"version": "1.0.0"}');
    expect(readJson('/path/to/file.json')).toEqual({ version: '1.0.0' });
    expect(readFileSync).toHaveBeenCalledWith('/path/to/file.json', 'utf-8');
  });

  it('propagates errors from readFileSync', () => {
    vi.mocked(readFileSync).mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(() => readJson('/nonexistent.json')).toThrow('ENOENT');
  });
});

// 【補足】validateVersion(version, formatKey, name): formatKey（'X.Y.Z' など）に対応する正規表現に
// version が合わなければ「Invalid <name>: ... Must be in <format> format.」で例外を投げる。
// 未知の formatKey の場合も、黙って通さず例外にすることを確認している。
describe('validateVersion', () => {
  it('accepts a valid X.Y.Z version', () => {
    expect(() => validateVersion('1.2.3', 'X.Y.Z', 'test')).not.toThrow();
  });

  it('accepts a valid X.Y.Z-preview.N version', () => {
    expect(() =>
      validateVersion('1.2.3-preview.4', 'X.Y.Z-preview.N', 'test'),
    ).not.toThrow();
  });

  it('throws for an invalid X.Y.Z version', () => {
    expect(() => validateVersion('bad', 'X.Y.Z', 'test')).toThrow(
      'Invalid test: bad. Must be in X.Y.Z format.',
    );
  });

  it('throws when version does not match the requested format', () => {
    expect(() => validateVersion('1.2.3', 'X.Y.Z-preview.N', 'test')).toThrow(
      'Invalid test: 1.2.3. Must be in X.Y.Z-preview.N format.',
    );
  });

  it('throws for an unknown format key', () => {
    expect(() => validateVersion('1.2.3', 'unknown', 'test')).toThrow(
      'Invalid test: 1.2.3. Must be in unknown format.',
    );
  });
});

// 【補足】isExpectedMissingGitHubRelease: `gh release view` などの子プロセスが失敗したとき、
// それが「Release がまだ存在しない」という想定内の失敗かを判定する。メッセージ・stderr・stdout
// （子プロセスのエラーでは Buffer の場合がある）のいずれかに「not found」系の文言があれば true。
// 呼び出し側は true なら新規作成などへ進み、false なら本当のエラーとして扱う【推測】。
describe('isExpectedMissingGitHubRelease', () => {
  it('returns true when message contains "release not found"', () => {
    const error = new Error('release not found');
    expect(isExpectedMissingGitHubRelease(error)).toBe(true);
  });

  it('returns true when stderr contains "Not Found"', () => {
    const error = new Error('command failed');
    error.stderr = Buffer.from('Not Found');
    expect(isExpectedMissingGitHubRelease(error)).toBe(true);
  });

  it('returns true when stdout contains "release not found"', () => {
    const error = new Error('command failed');
    error.stdout = Buffer.from('release not found');
    expect(isExpectedMissingGitHubRelease(error)).toBe(true);
  });

  it('returns false for an unrelated error', () => {
    const error = new Error('network timeout');
    expect(isExpectedMissingGitHubRelease(error)).toBe(false);
  });

  it('handles errors without stderr or stdout properties', () => {
    const error = new Error('something went wrong');
    expect(isExpectedMissingGitHubRelease(error)).toBe(false);
  });
});

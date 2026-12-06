/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getVersion, resetVersionCache } from './version.js';
import { getPackageJson } from './package.js';

// 【補足】このファイルの役割: ./version.ts の getVersion()（CLI のバージョン文字列を返す）の単体テスト。
// getVersion() の解決順: (1) ビルド時に生成された ../generated/git-commit.js の CLI_VERSION、
// (2) 環境変数 CLI_VERSION、(3) package.json の version、(4) どれも無ければ 'unknown'。結果は Promise ごとキャッシュされる。
// package.json の読み込み（./package.js の getPackageJson）はモックし、返す値をテストごとに差し替えている。

vi.mock('./package.js', () => ({
  getPackageJson: vi.fn(),
}));

describe('version', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    resetVersionCache();
    process.env = { ...originalEnv };
    vi.mocked(getPackageJson).mockResolvedValue({ version: '1.0.0' });
  });

  // 【補足】process.env をコピーで置き換えてテスト内の変更を隔離し、終了後に元のオブジェクトへ戻す。
  // resetVersionCache() でキャッシュ済みの Promise も毎回破棄する。
  afterEach(() => {
    process.env = originalEnv;
  });

  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているため
  // 【推測】ビルド生成の CLI_VERSION が環境変数より優先されるため、生成済みの値がある環境では期待どおりにならず失敗する。
  it.skip('should return CLI_VERSION from env if set', async () => {
    process.env['CLI_VERSION'] = '2.0.0';
    const version = await getVersion();
    expect(version).toBe('2.0.0');
  });

  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているため
  it.skip('should prefer dot-accessible CLI_VERSION for bundled builds', async () => {
    (
      process.env as NodeJS.ProcessEnv & {
        CLI_VERSION?: string;
      }
    ).CLI_VERSION = '3.0.0';
    const version = await getVersion();
    expect(version).toBe('3.0.0');
  });

  it('should return version from package.json if CLI_VERSION is not set', async () => {
    delete process.env['CLI_VERSION'];
    const version = await getVersion();
    expect(version).toBe('1.0.0');
  });

  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているため
  it.skip('should return "unknown" if package.json is not found and CLI_VERSION is not set', async () => {
    delete process.env['CLI_VERSION'];
    vi.mocked(getPackageJson).mockResolvedValue(undefined);
    const version = await getVersion();
    expect(version).toBe('unknown');
  });

  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているため
  // 【補足】キャッシュの検証: 2 回目の getVersion() は package.json を読み直さず、1 回目の値を返すこと。
  it.skip('should cache the version and only call getPackageJson once', async () => {
    delete process.env['CLI_VERSION'];
    vi.mocked(getPackageJson).mockResolvedValue({ version: '1.2.3' });

    const version1 = await getVersion();
    expect(version1).toBe('1.2.3');
    expect(getPackageJson).toHaveBeenCalledTimes(1);

    // Change the mock value to simulate an update on disk
    vi.mocked(getPackageJson).mockResolvedValue({ version: '2.0.0' });

    const version2 = await getVersion();
    expect(version2).toBe('1.2.3'); // Should still be the cached version
    expect(getPackageJson).toHaveBeenCalledTimes(1); // Should not have been called again
  });
});

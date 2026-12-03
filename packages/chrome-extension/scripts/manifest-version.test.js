/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveNightlyBuildNumber,
  toChromeManifestVersion,
} from './manifest-version.js';

// 【補足】このファイルの役割: manifest-version.js（npm の semver を Chrome 拡張の manifest.json 用
// 「ドット区切り 4 整数、各 0〜65535」形式に変換する処理）のテスト。
// 4 つ目の要素で版の種類を表し、Chrome が「新しい版」と判定できるよう大小関係を保つ:
//   nightly（1〜59999、git のコミット数など）< preview（60000 + N）< stable（65535）
// 例: '0.20.0-preview.1' → '0.20.0.60001'、'0.20.0' → '0.20.0.65535'
// - toChromeManifestVersion(): 変換本体（不正な版や範囲外の値は例外）
// - resolveNightlyBuildNumber(): nightly の build 番号を「環境変数 → git のコミット数 → nightly の日付」の順で決める
// sync-extension.js が manifest.json を生成するときに使う。

// 【補足】child_process.execFileSync をスパイ化する。既定では本物をそのまま呼ぶ（素通し）が、
// resolveNightlyBuildNumber のテストでは git コマンドの結果を偽装するために差し替える。
// originalExecFileSync は本物の関数を保持し、afterEach で素通し動作に戻すのに使う。
const { mockExecFileSync, originalExecFileSync } = vi.hoisted(() => ({
  mockExecFileSync: vi.fn(),
  originalExecFileSync: { current: null },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  originalExecFileSync.current = actual.execFileSync;
  mockExecFileSync.mockImplementation((...args) =>
    actual.execFileSync(...args),
  );
  return { ...actual, execFileSync: mockExecFileSync };
});

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

// 【補足】期待値計算用: YYYYMMDD 形式の日付から「2000-01-01 からの経過日数」を求める
// （git 履歴が使えないときに nightly の build 番号として使われる値と同じ計算）。
const dateDerivedBuildNumber = (digits) => {
  const year = Math.floor(digits / 10000);
  const month = Math.floor((digits % 10000) / 100);
  const day = digits % 100;
  return (
    Math.floor(Date.UTC(year, month - 1, day) / 86_400_000) -
    Math.floor(Date.UTC(2000, 0, 1) / 86_400_000)
  );
};

// 【補足】変換規則の検証。localeCompare(..., { numeric: true }) で数値として比較し、
// preview.0 < preview.1 < stable、nightly < preview という大小関係が保たれることを確認している
// （Chrome は version の大小で自動更新するかを判断するため、順序が崩れると更新されない）。
describe('toChromeManifestVersion', () => {
  it('preserves a stable semantic version', () => {
    expect(toChromeManifestVersion('0.19.9')).toBe('0.19.9.65535');
  });

  it('accepts stable build metadata', () => {
    expect(toChromeManifestVersion('0.19.9+build.7')).toBe('0.19.9.65535');
  });

  it('maps consecutive preview releases below the stable release', () => {
    const preview0 = toChromeManifestVersion('0.20.0-preview.0');
    const preview1 = toChromeManifestVersion('0.20.0-preview.1');
    const stable = toChromeManifestVersion('0.20.0');
    expect(preview0).toBe('0.20.0.60000');
    expect(preview1).toBe('0.20.0.60001');
    expect(preview0.localeCompare(preview1, undefined, { numeric: true })).toBe(
      -1,
    );
    expect(preview1.localeCompare(stable, undefined, { numeric: true })).toBe(
      -1,
    );
  });

  it('uses an explicit monotonic build number for nightly releases', () => {
    const nightly1 = toChromeManifestVersion(
      '0.20.0-nightly.20260712.abc',
      1234,
    );
    const nightly2 = toChromeManifestVersion(
      '0.20.0-nightly.20260712.def',
      1235,
    );
    const preview = toChromeManifestVersion('0.20.0-preview.0');
    expect(nightly1).toBe('0.20.0.1234');
    expect(nightly2).toBe('0.20.0.1235');
    expect(nightly1.localeCompare(nightly2, undefined, { numeric: true })).toBe(
      -1,
    );
    expect(nightly2.localeCompare(preview, undefined, { numeric: true })).toBe(
      -1,
    );
  });

  it('rejects nightly releases without a valid monotonic build number', () => {
    expect(() =>
      toChromeManifestVersion('0.20.0-nightly.20260712.abc'),
    ).toThrow('Nightly extension build number is required');
    expect(() =>
      toChromeManifestVersion('0.20.0-nightly.20260712.abc', 60000),
    ).toThrow('Invalid nightly extension build number');
  });

  // 【補足】13 月 32 日や 2 月 30 日のような存在しない日付は拒否する（Date は自動で繰り上げてしまうため明示的に検証される）。
  it('rejects nightly releases with an impossible date', () => {
    expect(() =>
      toChromeManifestVersion('0.20.0-nightly.20261332.abc', 100),
    ).toThrow('Invalid extension package version');
    expect(() =>
      toChromeManifestVersion('0.20.0-nightly.20260230.abc', 100),
    ).toThrow('Invalid extension package version');
  });

  it('rejects non-numeric version components', () => {
    expect(() => toChromeManifestVersion('next')).toThrow(
      'Invalid extension package version',
    );
  });

  it('rejects out-of-range Chrome components and unsupported prereleases', () => {
    expect(() => toChromeManifestVersion('65536.0.0')).toThrow(
      'Invalid extension package version',
    );
    expect(() => toChromeManifestVersion('1.2.3-alpha.1')).toThrow(
      'Unsupported extension prerelease',
    );
    expect(() => toChromeManifestVersion('1.2.3-preview.5536')).toThrow(
      'Invalid extension package version',
    );
  });

  // 【補足】sync-extension.js を子プロセスで実際に実行し、出力先（EXTENSION_OUT_DIR）の manifest.json に
  // version（Chrome 用 4 整数）と version_name（元の semver 文字列）が書き込まれることを確認する結合テスト。
  it('writes the package version into the generated manifest', () => {
    const outputDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-chrome-ext-'));
    try {
      execFileSync(process.execPath, ['scripts/sync-extension.js'], {
        cwd: packageRoot,
        env: {
          ...process.env,
          EXTENSION_OUT_DIR: outputDir,
          // Pin the build number so the assertion is deterministic and does not
          // depend on git history (a shallow clone has no rev-list count).
          // build 番号を固定し、検証を決定的にして git 履歴に依存しないようにする
          // （shallow clone ではコミット数を rev-list で数えられない）。
          QWEN_CHROME_EXTENSION_BUILD_NUMBER: '1',
        },
      });
      const packageJson = JSON.parse(
        readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
      );
      const manifest = JSON.parse(
        readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'),
      );

      expect(manifest.version).toBe(
        toChromeManifestVersion(packageJson.version, 1),
      );
      expect(manifest.version_name).toBe(packageJson.version);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  }, 15_000);

  // 【補足】syncManifestVersion を同一プロセス内で直接呼び、nightly 版の package.json から manifest.json の version が
  // 環境変数の build 番号（42）で生成されることを確認する。変更した環境変数は finally で必ず元に戻す。
  it('writes a nightly version through syncManifestVersion', async () => {
    const sourceDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-ext-src-'));
    const outputDir = mkdtempSync(path.join(os.tmpdir(), 'qwen-ext-out-'));
    const savedOutDir = process.env.EXTENSION_OUT_DIR;
    const savedBuild = process.env.QWEN_CHROME_EXTENSION_BUILD_NUMBER;
    try {
      writeFileSync(
        path.join(sourceDir, 'package.json'),
        JSON.stringify({ version: '0.21.2-nightly.20260712.abc' }),
      );
      writeFileSync(
        path.join(outputDir, 'manifest.json'),
        JSON.stringify({ manifest_version: 3, name: 'test', version: '0.0.0' }),
      );
      process.env.EXTENSION_OUT_DIR = outputDir;
      process.env.QWEN_CHROME_EXTENSION_BUILD_NUMBER = '42';
      const { syncManifestVersion } = await import('./sync-extension.js');
      await syncManifestVersion(sourceDir);
      const manifest = JSON.parse(
        readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'),
      );
      expect(manifest.version).toBe('0.21.2.42');
      expect(manifest.version_name).toBe('0.21.2-nightly.20260712.abc');
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(outputDir, { recursive: true, force: true });
      if (savedOutDir === undefined) delete process.env.EXTENSION_OUT_DIR;
      else process.env.EXTENSION_OUT_DIR = savedOutDir;
      if (savedBuild === undefined)
        delete process.env.QWEN_CHROME_EXTENSION_BUILD_NUMBER;
      else process.env.QWEN_CHROME_EXTENSION_BUILD_NUMBER = savedBuild;
    }
  }, 15_000);
});

// 【補足】nightly の build 番号の決定順序を検証する:
// 1. 環境変数 QWEN_CHROME_EXTENSION_BUILD_NUMBER（1〜59999 の整数のみ有効。git は呼ばない）
// 2. git rev-list --count によるコミット数（shallow clone でない場合）
// 3. 上記が使えなければ nightly 版文字列内の日付から算出し、console.warn で警告
// 4. 日付も無ければ「環境変数を設定せよ」という対処法付きのエラー
// beforeEach で環境変数を消し console.warn を黙らせ、afterEach で環境変数と execFileSync を元に戻す。
describe('resolveNightlyBuildNumber', () => {
  const ENV_KEY = 'QWEN_CHROME_EXTENSION_BUILD_NUMBER';
  let savedEnv;
  let warnSpy;

  beforeEach(() => {
    savedEnv = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockExecFileSync.mockClear();
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedEnv;
    warnSpy.mockRestore();
    mockExecFileSync.mockImplementation((...args) =>
      originalExecFileSync.current(...args),
    );
  });

  it('returns undefined for non-nightly versions', () => {
    expect(resolveNightlyBuildNumber('0.21.2')).toBeUndefined();
    expect(resolveNightlyBuildNumber('1.0.0-preview.1')).toBeUndefined();
  });

  it('uses the environment variable override', () => {
    process.env[ENV_KEY] = '42';
    expect(resolveNightlyBuildNumber('0.21.2-nightly.20260712.abc')).toBe(42);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('rejects a malformed environment variable override by name', () => {
    process.env[ENV_KEY] = 'abc';
    expect(() =>
      resolveNightlyBuildNumber('0.21.2-nightly.20260712.abc'),
    ).toThrow(`Invalid ${ENV_KEY} "abc"`);
  });

  it('rejects an environment variable override in the preview range', () => {
    process.env[ENV_KEY] = '60000';
    expect(() =>
      resolveNightlyBuildNumber('0.21.2-nightly.20260712.abc'),
    ).toThrow(
      `Invalid ${ENV_KEY} "60000": expected a positive integer less than 60000.`,
    );
  });

  it('falls back to the nightly date on a shallow clone', () => {
    mockExecFileSync.mockReturnValue('true\n');
    expect(resolveNightlyBuildNumber('0.21.2-nightly.20260712.abc')).toBe(
      dateDerivedBuildNumber(20260712),
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it('derives the build number from git history', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (args.includes('--is-shallow-repository')) return 'false\n';
      if (args.includes('--count')) return '1234\n';
      throw new Error(`unexpected: ${args}`);
    });
    expect(resolveNightlyBuildNumber('0.21.2-nightly.20260712.abc')).toBe(1234);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('falls back to the nightly date when git rev-list fails', () => {
    mockExecFileSync.mockImplementation((_cmd, args) => {
      if (args.includes('--is-shallow-repository')) return 'false\n';
      throw new Error('git failed');
    });
    expect(resolveNightlyBuildNumber('0.21.2-nightly.20260712.abc')).toBe(
      dateDerivedBuildNumber(20260712),
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it('falls back to the nightly date when git is unavailable', () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('spawn git ENOENT');
    });
    expect(resolveNightlyBuildNumber('0.21.2-nightly.20260712.abc')).toBe(
      dateDerivedBuildNumber(20260712),
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it('throws an actionable error without git history or a nightly date', () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('spawn git ENOENT');
    });
    expect(() =>
      resolveNightlyBuildNumber('0.21.2-nightly.notadate.abc'),
    ).toThrow(`Set ${ENV_KEY}`);
  });
});

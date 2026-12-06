/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import {
  BUN_OPTIMIZED_X64_REQUIRED_CPU_FLAGS,
  annotateNetworkError,
  fetchManifest,
  fetchVersionManifest,
  getWindowsBuildNumber,
  needsNodeSEA,
  pickFile,
  pickFileForPlatform,
  verifySHA256,
  downloadFile,
  enforceHTTPS,
  isRetryableError,
  ErrDownloadStalled,
  parseLinuxCpuFlags,
  linuxCpuSupportsBunBaselineX64,
  linuxCpuSupportsBunOptimizedX64,
} from '../manifest.js';
import type { ManifestFile, ManifestJSON } from '../updateTypes.js';

// 【補足】このファイルの役割: update/manifest.ts（ネイティブ版の配布物を扱う通信・選択・検証の部品群）
// の単体テスト。対象は次のとおり:
// - fetchManifest / fetchVersionManifest: 配布元の manifest.json（最新版・版ごと）の取得と形式検証
// - pickFile / pickFileForPlatform: OS・CPU・Windows ビルド番号・CPU 命令セットに合う実行ファイルの選択
// - verifySHA256 / downloadFile / enforceHTTPS / isRetryableError / ErrDownloadStalled:
//   ダウンロードの安全性（HTTPS 強制・ハッシュ検証）と再試行の判定
// - annotateNetworkError: ネットワークエラーへの URL・タイムアウト・プロキシ設定のヒントの付加
// 呼び出し元は qwen/releasePolicy.ts（マニフェスト取得・ファイル選択）と
// nativeInstallationService.ts（ダウンロード・検証）。ネットワークは globalThis.fetch の差し替えで模擬する。

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------
// モック

// 【補足】manifest.ts が使う定数（CLI 名）とロガーだけを差し替え、@qwen-code/core 全体を読み込まない。
vi.mock('@qwen-code/core', () => ({
  BRAND_FIXED_CLI_BIN: 'qwen',
  runLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------
// テストデータ

// 【補足】正常なマニフェストの例。latest（最新版）、published_at（公開日時）、files（OS/CPU ごとの
// 配布物の URL と SHA256）、rollback_versions（ロールバック候補の版）を持つ。
const VALID_MANIFEST: ManifestJSON = {
  latest: '0.3.0',
  published_at: '2026-04-24T12:00:00Z',
  files: [
    {
      os: 'darwin',
      arch: 'arm64',
      url: 'https://cdn.example.com/test-cli-darwin-arm64.tar.gz',
      sha256: 'aabbccdd',
    },
    {
      os: 'darwin',
      arch: 'x64',
      url: 'https://cdn.example.com/test-cli-darwin-x64.tar.gz',
      sha256: 'eeff0011',
    },
    {
      os: 'linux',
      arch: 'x64',
      url: 'https://cdn.example.com/test-cli-linux-x64.tar.gz',
      sha256: '22334455',
    },
    {
      os: 'linux',
      arch: 'arm64',
      url: 'https://cdn.example.com/test-cli-linux-arm64.tar.gz',
      sha256: '66778899',
    },
    {
      os: 'windows',
      arch: 'x64',
      url: 'https://cdn.example.com/test-cli-windows-x64.zip',
      sha256: 'aabb0011',
    },
  ],
  rollback_versions: ['0.2.0', '0.1.9'],
};

// ---------------------------------------------------------------------------
// fetchManifest / fetchVersionManifest
// ---------------------------------------------------------------------------
// fetchManifest / fetchVersionManifest のテスト

// 【補足】最新版マニフェスト（<baseURL>/channels/manifest.json）の取得の検証。URL の組み立て、
// User-Agent ヘッダー、HTTP エラー・形式不正・通信エラー時の例外、エラーメッセージへの URL /
// タイムアウト / プロキシ情報の付加（ただし二重付加はしない）を確認する。
// globalThis.fetch をモック関数に差し替え、afterEach で本物に戻す。
describe('fetchManifest', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it('should fetch and parse a valid manifest', async () => {
    const mockFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(VALID_MANIFEST), { status: 200 }),
      );
    globalThis.fetch = mockFn;

    const result = await fetchManifest('https://cdn.example.com/test-cli');

    expect(mockFn).toHaveBeenCalledWith(
      'https://cdn.example.com/test-cli/channels/manifest.json',
      expect.objectContaining({
        headers: { 'User-Agent': 'qwen-updater' },
      }),
    );
    expect(result.latest).toBe('0.3.0');
    expect(result.files).toHaveLength(5);
    expect(result.rollback_versions).toEqual(['0.2.0', '0.1.9']);
  });

  it('should strip trailing slash from baseURL', async () => {
    const mockFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(VALID_MANIFEST), { status: 200 }),
      );
    globalThis.fetch = mockFn;

    await fetchManifest('https://cdn.example.com/test-cli/');

    expect(mockFn).toHaveBeenCalledWith(
      'https://cdn.example.com/test-cli/channels/manifest.json',
      expect.anything(),
    );
  });

  it('should throw on HTTP 404', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

    await expect(
      fetchManifest('https://cdn.example.com/test-cli'),
    ).rejects.toThrow('Manifest fetch failed: 404 Not Found');
  });

  it('should throw on HTTP 500', async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response('Internal Server Error', {
        status: 500,
        statusText: 'Internal Server Error',
      }),
    );

    await expect(
      fetchManifest('https://cdn.example.com/test-cli'),
    ).rejects.toThrow('Manifest fetch failed: 500');
  });

  it('should throw on invalid manifest format (missing latest)', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [] }), { status: 200 }),
      );

    await expect(
      fetchManifest('https://cdn.example.com/test-cli'),
    ).rejects.toThrow('Invalid manifest format');
  });

  it('should throw on invalid manifest format (missing files)', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ latest: '1.0.0' }), { status: 200 }),
      );

    await expect(
      fetchManifest('https://cdn.example.com/test-cli'),
    ).rejects.toThrow('Invalid manifest format');
  });

  it('should throw on network error', async () => {
    globalThis.fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network error'));

    await expect(
      fetchManifest('https://cdn.example.com/test-cli'),
    ).rejects.toThrow('Network error');
  });

  it('should annotate a bare fetch error with the url and timeout', async () => {
    globalThis.fetch = vi.fn().mockRejectedValueOnce(new Error('fetch failed'));

    await expect(
      fetchManifest('https://cdn.example.com/test-cli'),
    ).rejects.toThrow(
      'fetch failed [url: https://cdn.example.com/test-cli/channels/manifest.json, timeout:',
    );
  });

  // 【補足】証明書エラーは社内プロキシによる TLS 傍受が原因であることが多いため、設定されている
  // プロキシ環境変数名（HTTPS_PROXY）をメッセージに添える。元の code と cause（原因の例外）は保つこと。
  it('should keep the error code and add proxy env names for certificate errors', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.internal:8080');
    globalThis.fetch = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('unable to verify the first certificate'), {
        code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      }),
    );

    const error = await fetchManifest('https://cdn.example.com/test-cli').catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('proxy env: HTTPS_PROXY');
    expect((error as { code?: string }).code).toBe(
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    );
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(Error);
  });

  it('should not annotate the HTTP status error twice', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

    const error = await fetchManifest('https://cdn.example.com/test-cli').catch(
      (caught: unknown) => caught,
    );

    expect((error as Error).message).toBe(
      'Manifest fetch failed: 404 Not Found [url: https://cdn.example.com/test-cli/channels/manifest.json]',
    );
  });
});

// 【補足】特定の版のマニフェスト（<baseURL>/channels/<版>/manifest.json）の取得の検証。
// 先頭の v の除去、SemVer のビルドメタデータの許可、指定版が無い（404）場合に最新版へ
// フォールバックしないこと、取得結果の版が要求と食い違う場合の拒否、不正な版文字列
// （パストラバーサル ../ など）は通信前に拒否することを確認する。
describe('fetchVersionManifest', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('should fetch version-specific manifest with correct URL', async () => {
    const versionManifest = { ...VALID_MANIFEST, latest: '0.2.0' };
    const mockFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(versionManifest), { status: 200 }),
      );
    globalThis.fetch = mockFn;

    const result = await fetchVersionManifest(
      'https://cdn.example.com/test-cli',
      '0.2.0',
    );

    expect(mockFn).toHaveBeenCalledWith(
      'https://cdn.example.com/test-cli/channels/0.2.0/manifest.json',
      expect.anything(),
    );
    expect(result.latest).toBe('0.2.0');
  });

  it('accepts a leading v and fetches the normalized version channel', async () => {
    const versionManifest = { ...VALID_MANIFEST, latest: '1.2.3' };
    const mockFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(versionManifest), { status: 200 }),
      );
    globalThis.fetch = mockFn;

    await fetchVersionManifest(
      'https://cdn.example.com/test-cli',
      'v1.2.3',
    );

    expect(mockFn).toHaveBeenCalledWith(
      'https://cdn.example.com/test-cli/channels/1.2.3/manifest.json',
      expect.anything(),
    );
  });

  it('accepts valid SemVer build metadata', async () => {
    const versionManifest = {
      ...VALID_MANIFEST,
      latest: '1.2.3+build.1',
    };
    const mockFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(versionManifest), { status: 200 }),
      );
    globalThis.fetch = mockFn;

    await fetchVersionManifest(
      'https://cdn.example.com/test-cli',
      '1.2.3+build.1',
    );

    expect(mockFn).toHaveBeenCalledWith(
      'https://cdn.example.com/test-cli/channels/1.2.3+build.1/manifest.json',
      expect.anything(),
    );
  });

  it('reports a missing requested version without falling back to latest', async () => {
    const mockFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    globalThis.fetch = mockFn;

    await expect(
      fetchVersionManifest(
        'https://cdn.example.com/test-cli',
        'v1.1.5-task1',
      ),
    ).rejects.toThrow('Requested version v1.1.5-task1 was not found');

    expect(mockFn).toHaveBeenCalledTimes(1);
    expect(mockFn).toHaveBeenCalledWith(
      'https://cdn.example.com/test-cli/channels/1.1.5-task1/manifest.json',
      expect.anything(),
    );
  });

  it('rejects a version manifest that resolves to a different version', async () => {
    const mockFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(VALID_MANIFEST), { status: 200 }),
      );
    globalThis.fetch = mockFn;

    await expect(
      fetchVersionManifest('https://cdn.example.com/test-cli', '1.2.3'),
    ).rejects.toThrow(
      'Version manifest mismatch: requested 1.2.3, received 0.3.0',
    );
  });

  it.each(['../1.2.3', '01.2.3', '1.2.3.4', '1.2.3-foo..bar'])(
    'rejects invalid version %s without making a request',
    async (version) => {
      const mockFn = vi.fn();
      globalThis.fetch = mockFn;

      await expect(
        fetchVersionManifest('https://cdn.example.com/test-cli', version),
      ).rejects.toThrow(`Invalid version: ${version}`);
      expect(mockFn).not.toHaveBeenCalled();
    },
  );
});

// ---------------------------------------------------------------------------
// pickFile
// ---------------------------------------------------------------------------
// pickFile のテスト（実行環境に合う配布ファイルの選択）

// 【補足】pickFileForPlatform(files, platform, arch, windowsBuild?, optimizedCpu?) は、
// OS 名（win32 → windows）、CPU 名の別名（aarch64 ⇔ arm64、amd64 ⇔ x64）を吸収して選ぶ。
// Linux x64 は CPU が AVX2 等の拡張命令に対応していなければ "baseline" 版を、Windows は
// ビルド 17763（1809）未満なら Node SEA 形式の legacy 版を選ぶ。pickFile は現在の実行環境で
// pickFileForPlatform を呼ぶ薄いラッパー。

describe('pickFile', () => {
  const files: ManifestFile[] = VALID_MANIFEST.files;

  it('should pick darwin-arm64 on macOS ARM', () => {
    const result = pickFileForPlatform(files, 'darwin', 'arm64');
    expect(result).not.toBeNull();
    expect(result!.os).toBe('darwin');
    expect(result!.arch).toBe('arm64');
  });

  it('should pick linux-x64 on Linux x64', () => {
    const result = pickFileForPlatform(files, 'linux', 'x64');
    expect(result).not.toBeNull();
    expect(result!.os).toBe('linux');
    expect(result!.arch).toBe('x64');
  });

  it('should return null for empty files array', () => {
    const result = pickFile([]);
    expect(result).toBeNull();
  });

  it('should return null when no matching platform', () => {
    const onlyWindows: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'x64',
        url: 'https://example.com/win.zip',
        sha256: 'abc',
      },
    ];

    expect(pickFileForPlatform(onlyWindows, 'darwin', 'arm64')).toBeNull();
  });

  it('should handle arch aliases (aarch64 -> arm64)', () => {
    const aliasFiles: ManifestFile[] = [
      {
        os: 'darwin',
        arch: 'aarch64',
        url: 'https://example.com/darwin-aarch64.tar.gz',
        sha256: 'xyz',
      },
    ];

    const result = pickFileForPlatform(aliasFiles, 'darwin', 'arm64');
    expect(result).not.toBeNull();
    expect(result!.arch).toBe('aarch64');
  });

  it('picks for the current platform the same file as an explicit lookup', () => {
    expect(pickFile(files)).toEqual(
      pickFileForPlatform(files, process.platform, process.arch),
    );
  });

  it('parses Windows build numbers from os.release()', () => {
    expect(getWindowsBuildNumber('10.0.14393')).toBe(14393);
    expect(getWindowsBuildNumber('10.0.17763')).toBe(17763);
    expect(getWindowsBuildNumber('invalid')).toBeNull();
  });

  it('requires node-sea only on pre-1809 Windows builds', () => {
    expect(needsNodeSEA('win32', 17762)).toBe(true);
    expect(needsNodeSEA('win32', 17763)).toBe(false);
    expect(needsNodeSEA('win32', 19045)).toBe(false);
    expect(needsNodeSEA('win32', null)).toBe(false);
    expect(needsNodeSEA('linux', null)).toBe(false);
    expect(needsNodeSEA('darwin', null)).toBe(false);
  });

  // 【補足】/proc/cpuinfo の flags 行から CPU 命令セットを読み取り、Bun の最適化版 x64 ビルドに必要な
  // 命令（avx2・bmi1・bmi2・fma など）がそろっているかを判定する。
  it('detects the full Linux x64 CPU profile needed for Bun optimized builds', () => {
    const optimizedCpuinfo = [
      'processor : 0',
      'flags : fpu sse4_2 popcnt avx avx2 bmi1 bmi2 fma',
    ].join('\n');

    expect(parseLinuxCpuFlags(optimizedCpuinfo)).toEqual(
      new Set(['fpu', 'sse4_2', 'popcnt', 'avx', 'avx2', 'bmi1', 'bmi2', 'fma']),
    );
    expect(linuxCpuSupportsBunBaselineX64(optimizedCpuinfo)).toBe(true);
    expect(linuxCpuSupportsBunOptimizedX64(optimizedCpuinfo)).toBe(true);
  });

  // 【補足】AVX2 だけあっても BMI/FMA が欠けていれば最適化版は不可（baseline 版なら可）。
  it('rejects AVX2-only Linux x64 CPUs for Bun optimized builds', () => {
    const avx2OnlyCpuinfo = [
      'processor : 0',
      'flags : fpu sse4_2 popcnt avx avx2',
    ].join('\n');

    expect(linuxCpuSupportsBunBaselineX64(avx2OnlyCpuinfo)).toBe(true);
    expect(linuxCpuSupportsBunOptimizedX64(avx2OnlyCpuinfo)).toBe(false);
  });

  it('picks the Linux x64 baseline file when optimized CPU flags are missing', () => {
    const linuxFiles: ManifestFile[] = [
      {
        os: 'linux',
        arch: 'amd64',
        url: 'https://example.com/test-cli-linux-x64.tar.gz',
        sha256: 'standard',
      },
      {
        os: 'linux',
        arch: 'amd64-baseline',
        url: 'https://example.com/test-cli-linux-x64-baseline.tar.gz',
        sha256: 'baseline',
      },
    ];

    const result = pickFileForPlatform(
      linuxFiles,
      'linux',
      'x64',
      null,
      false,
    );

    expect(result?.arch).toBe('amd64-baseline');
    expect(result?.url).toContain('baseline');
  });

  it('picks the standard Linux x64 file when optimized CPU flags are present', () => {
    const linuxFiles: ManifestFile[] = [
      {
        os: 'linux',
        arch: 'amd64-baseline',
        url: 'https://example.com/test-cli-linux-x64-baseline.tar.gz',
        sha256: 'baseline',
      },
      {
        os: 'linux',
        arch: 'amd64',
        url: 'https://example.com/test-cli-linux-x64.tar.gz',
        sha256: 'standard',
      },
    ];

    const result = pickFileForPlatform(
      linuxFiles,
      'linux',
      'x64',
      null,
      true,
    );

    expect(result?.arch).toBe('amd64');
    expect(result?.url).not.toContain('baseline');
  });

  it('picks the node-sea legacy Windows file on pre-1809 builds', () => {
    const windowsFiles: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-x64.zip',
        sha256: 'standard',
      },
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'node-sea',
        variant: 'legacy',
        max_windows_build: 17762,
        url: 'https://example.com/test-cli-windows-x64-legacy.zip',
        sha256: 'legacy',
      },
    ];

    const result = pickFileForPlatform(windowsFiles, 'win32', 'x64', 14393);
    expect(result?.runtime).toBe('node-sea');
    expect(result?.url).toContain('legacy');
  });

  it('picks the node-sea legacy Windows file when the manifest uses x64 arch', () => {
    const windowsFiles: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'x64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-x64.zip',
        sha256: 'standard',
      },
      {
        os: 'windows',
        arch: 'x64',
        runtime: 'node-sea',
        variant: 'legacy',
        max_windows_build: 17762,
        url: 'https://example.com/test-cli-windows-x64-legacy.zip',
        sha256: 'legacy',
      },
    ];

    const result = pickFileForPlatform(windowsFiles, 'win32', 'x64', 17762);
    expect(result?.runtime).toBe('node-sea');
    expect(result?.arch).toBe('x64');
  });

  it('picks the standard Windows file on 1809+ builds', () => {
    const windowsFiles: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-x64.zip',
        sha256: 'standard',
      },
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'node-sea',
        variant: 'legacy',
        max_windows_build: 17762,
        url: 'https://example.com/test-cli-windows-x64-legacy.zip',
        sha256: 'legacy',
      },
    ];

    const result = pickFileForPlatform(windowsFiles, 'win32', 'x64', 17763);
    expect(result?.runtime).toBe('bun');
    expect(result?.url).not.toContain('legacy');
  });

  it('picks the Bun Windows file on 1809+ builds without consulting AVX2', () => {
    const windowsFiles: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-x64.zip',
        sha256: 'standard',
      },
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'node-sea',
        variant: 'legacy',
        max_windows_build: 17762,
        url: 'https://example.com/test-cli-windows-x64-legacy.zip',
        sha256: 'legacy',
      },
    ];

    const result = pickFileForPlatform(windowsFiles, 'win32', 'x64', 19045);
    expect(result?.runtime).toBe('bun');
    expect(result?.url).not.toContain('legacy');
  });

  it('returns null on pre-1809 Windows when only incompatible Bun files exist', () => {
    const windowsFiles: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-x64.zip',
        sha256: 'standard',
      },
    ];

    expect(
      pickFileForPlatform(windowsFiles, 'win32', 'x64', 14393),
    ).toBeNull();
  });

  it('picks the native Windows arm64 file', () => {
    const windowsFiles: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-x64.zip',
        sha256: 'standard-x64',
      },
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'node-sea',
        variant: 'legacy',
        max_windows_build: 17762,
        url: 'https://example.com/test-cli-windows-x64-legacy.zip',
        sha256: 'legacy',
      },
      {
        os: 'windows',
        arch: 'arm64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-arm64.zip',
        sha256: 'standard-arm64',
      },
    ];

    const result = pickFileForPlatform(windowsFiles, 'win32', 'arm64', 26100);
    expect(result?.arch).toBe('arm64');
    expect(result?.runtime).toBe('bun');
    expect(result?.url).toContain('arm64');
  });

  it('returns null for Windows arm64 when the release ships no arm64 file', () => {
    const windowsFiles: ManifestFile[] = [
      {
        os: 'windows',
        arch: 'amd64',
        runtime: 'bun',
        variant: 'standard',
        min_windows_build: 17763,
        url: 'https://example.com/test-cli-windows-x64.zip',
        sha256: 'standard-x64',
      },
    ];

    expect(
      pickFileForPlatform(windowsFiles, 'win32', 'arm64', 26100),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// build-config.json drift prevention
// ---------------------------------------------------------------------------
// build-config.json との不一致を防ぐ。

// These files live at the repo root, which a copy of the CLI package without
// the build scripts lacks; skip the drift checks there instead of failing.
// Walk up from __tests__ → update → installation → src → cli → packages → root
// これらのファイルはリポジトリのルートにある。ビルドスクリプトを含まない
// CLI パッケージのコピーにはないため、その場合は不一致の確認を省く。
// __tests__ → update → installation → src → cli → packages → ルートの順に親をたどる。
const repoRoot = resolve(__dirname, '../../../../../../');
const installScriptPath = resolve(repoRoot, 'scripts/install.sh');
const buildConfigPath = resolve(repoRoot, 'scripts/build-config.json');

describe('build-config.json sync', () => {
  it.skipIf(!existsSync(installScriptPath))(
    'Linux install.sh uses the same Bun optimized x64 CPU flags as TypeScript selection',
    () => {
      const installScript = readFileSync(installScriptPath, 'utf-8');
      const match = installScript.match(
        /^BUN_OPTIMIZED_X64_REQUIRED_CPU_FLAGS=\(([^)]*)\)$/m,
      );

      expect(match).not.toBeNull();
      expect(match?.[1].trim().split(/\s+/)).toEqual([
        ...BUN_OPTIMIZED_X64_REQUIRED_CPU_FLAGS,
      ]);
    },
  );

  it.skipIf(!existsSync(buildConfigPath))(
    'WINDOWS_BUN_MIN_BUILD matches scripts/build-config.json',
    () => {
      const config = JSON.parse(readFileSync(buildConfigPath, 'utf-8'));
      // needsNodeSEA uses WINDOWS_BUN_MIN_BUILD internally — verify via boundary:
      // build 17762 (legacyMaxBuild) → needs SEA; build 17763 (bunMinBuild) → does not.
      // needsNodeSEA が内部で使う WINDOWS_BUN_MIN_BUILD の境界を確認する。
      // ビルド 17762（legacyMaxBuild）では SEA が必要で、17763（bunMinBuild）では不要。
      expect(config.windows.bunMinBuild).toBe(17763);
      expect(config.windows.legacyMaxBuild).toBe(17762);
      expect(needsNodeSEA('win32', config.windows.legacyMaxBuild)).toBe(true);
      expect(needsNodeSEA('win32', config.windows.bunMinBuild)).toBe(false);
    },
  );
});

// ---------------------------------------------------------------------------
// verifySHA256
// ---------------------------------------------------------------------------
// verifySHA256 のテスト

// 【補足】ダウンロードしたファイルの SHA256 がマニフェストの値と一致するかの検証。大文字小文字を
// 区別しないこと、不一致・ファイルなしで例外になること、空ファイルの既知ハッシュで通ることを確認する。
// 改ざん・破損した実行ファイルを有効化しないための最後の砦。

describe('verifySHA256', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'manifest-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('should pass for matching SHA256', async () => {
    const content = 'hello world';
    const filePath = join(tmpDir, 'test.txt');
    await writeFile(filePath, content);

    await expect(
      verifySHA256(
        filePath,
        'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
      ),
    ).resolves.toBeUndefined();
  });

  it('should pass for case-insensitive SHA256 comparison', async () => {
    const content = 'hello world';
    const filePath = join(tmpDir, 'test.txt');
    await writeFile(filePath, content);

    await expect(
      verifySHA256(
        filePath,
        'B94D27B9934D3E08A52E52D7DA7DABFAC484EFE37A5380EE9088F7ACE2EFCDE9',
      ),
    ).resolves.toBeUndefined();
  });

  it('should throw on SHA256 mismatch', async () => {
    const filePath = join(tmpDir, 'test.txt');
    await writeFile(filePath, 'hello world');

    await expect(
      verifySHA256(filePath, '0000000000000000000000000000000000000000'),
    ).rejects.toThrow('SHA256 mismatch');
  });

  it('should throw on non-existent file', async () => {
    await expect(
      verifySHA256(join(tmpDir, 'nonexistent.txt'), 'abc'),
    ).rejects.toThrow();
  });

  it('should handle empty file', async () => {
    const filePath = join(tmpDir, 'empty.txt');
    await writeFile(filePath, '');

    await expect(
      verifySHA256(
        filePath,
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      ),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// downloadFile
// ---------------------------------------------------------------------------
// downloadFile のテスト

// 【補足】ダウンロード処理の基本動作（成功時の書き込み、HTTP エラー、空のレスポンスボディ、
// エラーメッセージへの URL の付加）を検証する。

describe('downloadFile', () => {
  let tmpDir: string;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'download-test-'));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('should download file successfully', async () => {
    const content = 'binary-content-here';
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(content, { status: 200 }));

    const destPath = join(tmpDir, 'downloaded.bin');
    await downloadFile('https://cdn.example.com/file.tar.gz', destPath);

    const { readFile } = await import('node:fs/promises');
    const written = await readFile(destPath, 'utf-8');
    expect(written).toBe(content);
  });

  it('should throw on HTTP error', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

    const destPath = join(tmpDir, 'should-not-exist.bin');
    await expect(
      downloadFile('https://cdn.example.com/missing.tar.gz', destPath),
    ).rejects.toThrow('Download failed: 404 Not Found');
  });

  it('should throw on empty response body', async () => {
    const response = new Response(null, { status: 200 });
    Object.defineProperty(response, 'body', { value: null });
    globalThis.fetch = vi.fn().mockResolvedValueOnce(response);

    const destPath = join(tmpDir, 'empty.bin');
    await expect(
      downloadFile('https://cdn.example.com/empty.tar.gz', destPath),
    ).rejects.toThrow('empty response body');
  });

  it('should name the failing url when a download error is propagated', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

    const destPath = join(tmpDir, 'annotated.bin');
    await expect(
      downloadFile('https://cdn.example.com/missing.tar.gz', destPath),
    ).rejects.toThrow(
      'Download failed: 404 Not Found [url: https://cdn.example.com/missing.tar.gz, timeout:',
    );
  });
});

// 【補足】annotateNetworkError(error, url, timeoutMs?) はネットワークエラーのメッセージに
// "[url: ..., timeout: ...ms]" を付け足し、証明書関連ならプロキシ環境変数のヒントも加える。
// 元の name / code は保ち、元の例外を cause に入れる。既に URL を含むメッセージはそのまま返す。
describe('annotateNetworkError', () => {
  const url = 'https://cdn.example.com/test-cli-darwin-arm64.tar.gz';

  it('returns the original error when its message already names the url', () => {
    const stalled = new ErrDownloadStalled(url, 60);
    expect(annotateNetworkError(stalled, url, 1000)).toBe(stalled);
  });

  it('appends url and timeout while preserving name and code', () => {
    const original = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
    });
    original.name = 'SocketError';

    const annotated = annotateNetworkError(original, url, 300000);

    expect(annotated.message).toBe(
      `socket hang up [url: ${url}, timeout: 300000ms]`,
    );
    expect(annotated.name).toBe('SocketError');
    expect((annotated as { code?: string }).code).toBe('ECONNRESET');
    expect(annotated.cause).toBe(original);
  });

  it('wraps non-Error throws', () => {
    const annotated = annotateNetworkError('boom', url);
    expect(annotated.message).toBe(`boom [url: ${url}]`);
  });

  it('notes when no proxy env is set for certificate errors', () => {
    const annotated = annotateNetworkError(
      new Error('self-signed certificate in certificate chain'),
      url,
    );
    expect(annotated.message).toMatch(/proxy env: |no proxy env set/);
  });

  // Localized OS text and OpenSSL's numeric form carry none of the English
  // keywords, so the errno code has to trigger the proxy hint too.
  // 翻訳された OS のメッセージにも OpenSSL の数値表現にも英語のキーワードが
  // 含まれないので、errno コードでもプロキシに関するヒントを表示する必要がある。
  it('flags a certificate errno code when the message has no keywords', () => {
    const annotated = annotateNetworkError(
      Object.assign(new Error('ssl handshake aborted'), {
        code: 'CERT_HAS_EXPIRED',
      }),
      url,
    );
    expect(annotated.message).toMatch(/proxy env: |no proxy env set/);
  });

  it('flags the OpenSSL numeric error form without a code', () => {
    const annotated = annotateNetworkError(
      new Error('error:0A000086:X509 routines::verify failed'),
      url,
    );
    expect(annotated.message).toMatch(/proxy env: |no proxy env set/);
  });

  it('does not add a proxy hint to a plain socket error', () => {
    const annotated = annotateNetworkError(
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      url,
    );
    expect(annotated.message).not.toMatch(/proxy env: |no proxy env set/);
  });
});

// ---------------------------------------------------------------------------
// enforceHTTPS
// ---------------------------------------------------------------------------
// enforceHTTPS のテスト

// 【補足】ダウンロード URL に HTTPS を強制する。平文 HTTP は改ざん（中間者攻撃）の危険があるため
// 拒否し、例外は開発用の localhost / 127.0.0.1 だけ。スキーム名の大文字小文字は区別しない。

describe('enforceHTTPS', () => {
  it('should allow https URLs', () => {
    expect(() =>
      enforceHTTPS('https://cdn.example.com/file.tar.gz'),
    ).not.toThrow();
  });

  it('should allow http://localhost', () => {
    expect(() =>
      enforceHTTPS('http://localhost:8080/file.tar.gz'),
    ).not.toThrow();
  });

  it('should allow http://127.0.0.1', () => {
    expect(() =>
      enforceHTTPS('http://127.0.0.1:3000/file.tar.gz'),
    ).not.toThrow();
  });

  it('should reject http:// non-local URLs', () => {
    expect(() => enforceHTTPS('http://cdn.example.com/file.tar.gz')).toThrow(
      'HTTPS required',
    );
  });

  it('should reject HTTP with uppercase', () => {
    expect(() => enforceHTTPS('HTTP://cdn.example.com/file.tar.gz')).toThrow(
      'HTTPS required',
    );
  });

  it('should allow HTTPS with mixed case', () => {
    expect(() =>
      enforceHTTPS('HTTPS://cdn.example.com/file.tar.gz'),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// isRetryableError
// ---------------------------------------------------------------------------
// isRetryableError のテスト

// 【補足】ダウンロード失敗を再試行すべきかの判定。一時的な通信障害（停止検知・接続リセット・
// タイムアウトなど）は再試行し、HTTP 4xx・ハッシュ不一致・Error 以外の値は再試行しない
// （何度やっても結果が変わらないため）。

describe('isRetryableError', () => {
  it('should return true for ErrDownloadStalled', () => {
    const err = new ErrDownloadStalled('https://example.com/file', 60);
    expect(isRetryableError(err)).toBe(true);
  });

  it('should return true for network errors (fetch failed)', () => {
    expect(isRetryableError(new Error('fetch failed'))).toBe(true);
  });

  it('should return true for ECONNRESET', () => {
    expect(isRetryableError(new Error('ECONNRESET'))).toBe(true);
  });

  it('should return true for ECONNREFUSED', () => {
    expect(isRetryableError(new Error('ECONNREFUSED'))).toBe(true);
  });

  it('should return true for ETIMEDOUT', () => {
    expect(isRetryableError(new Error('ETIMEDOUT'))).toBe(true);
  });

  it('should return true for socket hang up', () => {
    expect(isRetryableError(new Error('socket hang up'))).toBe(true);
  });

  it('should return true for EPIPE', () => {
    expect(isRetryableError(new Error('EPIPE'))).toBe(true);
  });

  it('should return true for network error', () => {
    expect(isRetryableError(new Error('network error occurred'))).toBe(true);
  });

  it('should return false for HTTP 4xx errors', () => {
    expect(isRetryableError(new Error('HTTP 404 Not Found'))).toBe(false);
  });

  it('should return false for status 400', () => {
    expect(isRetryableError(new Error('status 403 Forbidden'))).toBe(false);
  });

  it('should return false for generic errors', () => {
    expect(isRetryableError(new Error('SHA256 mismatch'))).toBe(false);
  });

  it('should return false for non-Error objects', () => {
    expect(isRetryableError('string error')).toBe(false);
  });

  it('should return false for null', () => {
    expect(isRetryableError(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ErrDownloadStalled
// ---------------------------------------------------------------------------
// ErrDownloadStalled のテスト

// 【補足】ErrDownloadStalled は「一定秒数データが届かずダウンロードが止まった」ことを表す独自の
// エラークラス（Error を継承）。name・メッセージ内容・instanceof の判定を確認する。

describe('ErrDownloadStalled', () => {
  it('should have correct name', () => {
    const err = new ErrDownloadStalled('https://example.com/file', 60);
    expect(err.name).toBe('ErrDownloadStalled');
  });

  it('should include URL and stall seconds in message', () => {
    const err = new ErrDownloadStalled('https://example.com/binary.tar.gz', 60);
    expect(err.message).toContain('no data received for 60s');
    expect(err.message).toContain('https://example.com/binary.tar.gz');
  });

  it('should be an instance of Error', () => {
    const err = new ErrDownloadStalled('https://example.com/file', 30);
    expect(err).toBeInstanceOf(Error);
  });
});

// ---------------------------------------------------------------------------
// downloadFile retry behavior
// ---------------------------------------------------------------------------
// downloadFile の再試行の動作

// 【補足】downloadFile の HTTPS 強制と再試行の振る舞いを、fetch のモックで検証する。
// 4xx は 1 回で諦め、通信エラーは再試行して 2 回目で成功する、といった呼び出し回数を確認する。
describe('downloadFile retry', () => {
  const originalFetch = globalThis.fetch;
  let tmpDir: string;

  beforeEach(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    tmpDir = await mkdtemp(join(tmpdir(), 'retry-test-'));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    const { rm } = await import('node:fs/promises');
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('should reject http:// URLs (HTTPS enforcement)', async () => {
    const { join } = await import('node:path');
    const destPath = join(tmpDir, 'file.bin');
    await expect(
      downloadFile('http://cdn.example.com/file.tar.gz', destPath),
    ).rejects.toThrow('HTTPS required');
  });

  it('should allow http://localhost for dev', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const { join } = await import('node:path');
    const destPath = join(tmpDir, 'local-file.bin');
    await downloadFile('http://localhost:8080/file.tar.gz', destPath);

    const { readFile } = await import('node:fs/promises');
    const content = await readFile(destPath, 'utf-8');
    expect(content).toBe('ok');
  });

  it('should not retry on HTTP 404 (non-retryable)', async () => {
    const mockFn = vi
      .fn()
      .mockResolvedValue(
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );
    globalThis.fetch = mockFn;

    const { join } = await import('node:path');
    const destPath = join(tmpDir, 'missing.bin');
    await expect(
      downloadFile('https://cdn.example.com/missing.tar.gz', destPath),
    ).rejects.toThrow('404');

    // Should have been called only once (no retries for 4xx)
    // 4xx は再試行しないので、呼び出しは 1 回だけ。
    expect(mockFn).toHaveBeenCalledTimes(1);
  });

  it('should retry on network errors', async () => {
    const mockFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    globalThis.fetch = mockFn;

    const { join } = await import('node:path');
    const destPath = join(tmpDir, 'retried.bin');
    await downloadFile('https://cdn.example.com/file.tar.gz', destPath);

    // Should have retried once
    // 1 回再試行する想定。
    expect(mockFn).toHaveBeenCalledTimes(2);
  });
});

/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - ./live-host-installer.ts（macOS 用 Host アプリ「Qwen Live Host.app」のダウンロード・検証・インストール・起動）の単体テスト。
// - ネットワークは使わず、fetch の代わりに vi.fn<typeof fetch>() のモックを渡して応答（Response）を順番に返させる。
//   mockResolvedValueOnce を連ねると、呼ばれた順に 1 つずつ値を返す（1 回目はマニフェスト、2 回目は zip …）。
// - LiveHostInstaller は inspectInstalled / installLatest / launch を注入できるので、実際のファイル配置や
//   アプリ起動をせずに「導入済みか・入れ直すか・同時実行をまとめるか」などの判断ロジックだけを検証する。
// - 主な検証: OSS → GitHub のフォールバック、チェックサム不一致時の破棄、タイムアウト用 AbortSignal の分離、
//   署名の Team ID 照合、マニフェスト検証、非対応プラットフォームでの失敗、失敗時の再試行可否。
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';
import { displayLiveMessage } from '../i18n/messages.js';
import {
  downloadLiveHostRelease,
  isExpectedLiveHostSignature,
  LiveHostInstaller,
  LIVE_HOST_DOWNLOAD_TIMEOUT_MS,
  LIVE_HOST_MANIFEST_FETCH_TIMEOUT_MS,
  LIVE_HOST_OSS_BASE_URL,
  LIVE_HOST_RELEASE_BASE_URL,
  parseLiveHostReleaseManifest,
  resolveLiveHostAssetUrls,
  resolveLiveHostManifestUrls,
} from './live-host-installer.js';

// 【補足】ダミーの SHA-256（16 進 64 文字）。内容照合をしないテストで使う。
const sha = 'a'.repeat(64);

// 【補足】互換性のあるリリースマニフェストの見本（arm64 / x64 の zip 名・サイズ・SHA-256 を持つ）。
function manifest() {
  return {
    schemaVersion: 1,
    version: '0.1.0',
    protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    bundleId: 'com.alibaba.qwen-code.live-host',
    assets: {
      arm64: {
        name: 'Qwen-Live-Host-arm64.zip',
        size: 123,
        sha256: sha,
      },
      x64: {
        name: 'Qwen-Live-Host-x64.zip',
        size: 456,
        sha256: sha,
      },
    },
  };
}

// 【補足】指定したバイト列のサイズと本物の SHA-256 を入れたマニフェストを作る。
// ダウンロード後のチェックサム照合を実際に通す（または意図的に失敗させる）テスト用。
function manifestForBytes(version: string, bytes: Buffer) {
  const checksum = createHash('sha256').update(bytes).digest('hex');
  return {
    ...manifest(),
    version,
    assets: {
      arm64: {
        name: 'Qwen-Live-Host-arm64.zip',
        size: bytes.byteLength,
        sha256: checksum,
      },
      x64: {
        name: 'Qwen-Live-Host-x64.zip',
        size: bytes.byteLength,
        sha256: checksum,
      },
    },
  };
}

describe('LiveHostInstaller', () => {
  // 【補足】取得先 URL の組み立て: 第一候補が Alibaba Cloud OSS、予備が GitHub Releases の順で並ぶこと。
  // OSS はバージョンごとのパス（v0.1.0/）、GitHub は live-host-latest タグの固定パスになる点も確認する。
  it('prefers the OSS mirror and retains the independent GitHub fallback', () => {
    expect(LIVE_HOST_OSS_BASE_URL).toBe(
      'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/live-host',
    );
    expect(LIVE_HOST_RELEASE_BASE_URL).toBe(
      'https://github.com/QwenLM/qwen-code/releases/download/live-host-latest',
    );
    expect(resolveLiveHostManifestUrls()).toEqual([
      `${LIVE_HOST_OSS_BASE_URL}/latest/Qwen-Live-Host-manifest.json`,
      `${LIVE_HOST_RELEASE_BASE_URL}/Qwen-Live-Host-manifest.json`,
    ]);
    expect(
      resolveLiveHostAssetUrls('0.1.0', 'Qwen-Live-Host-arm64.zip'),
    ).toEqual([
      `${LIVE_HOST_OSS_BASE_URL}/v0.1.0/Qwen-Live-Host-arm64.zip`,
      `${LIVE_HOST_RELEASE_BASE_URL}/Qwen-Live-Host-arm64.zip`,
    ]);
  });

  // 【補足】OSS のマニフェストは取れたが zip が 503 で失敗した場合、GitHub 側に切り替える。その際、
  // OSS のマニフェスト（v0.1.0）と GitHub の zip を混ぜず、GitHub のマニフェスト（v0.2.0）と GitHub の zip の
  // 組で検証・保存すること（バージョン違いのチェックサムで誤判定しないため）。fetch の呼び出し順も確認する。
  it('falls back with a matching GitHub manifest and asset pair', async () => {
    const ossBytes = Buffer.from('oss-archive');
    const githubBytes = Buffer.from('github-archive');
    const ossManifest = manifestForBytes('0.1.0', ossBytes);
    const githubManifest = manifestForBytes('0.2.0', githubBytes);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(ossManifest))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(githubManifest))
      .mockResolvedValueOnce(
        new Response(githubBytes, {
          headers: { 'content-length': String(githubBytes.byteLength) },
        }),
      );
    const directory = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'live-host-download-test-'),
    );
    const destination = path.join(directory, 'host.zip');

    try {
      const release = await downloadLiveHostRelease(
        'arm64',
        destination,
        () => {},
        fetchImpl,
      );
      expect(release.manifest).toEqual(githubManifest);
      await expect(fsp.readFile(destination)).resolves.toEqual(githubBytes);
      expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
        resolveLiveHostManifestUrls()[0],
        resolveLiveHostAssetUrls(
          ossManifest.version,
          ossManifest.assets.arm64.name,
        )[0],
        resolveLiveHostManifestUrls()[1],
        resolveLiveHostAssetUrls(
          githubManifest.version,
          githubManifest.assets.arm64.name,
        )[1],
      ]);
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】OSS からダウンロードした zip のチェックサムが一致しない（同じサイズの壊れたデータ）場合、
  // それを捨てて GitHub にフォールバックし、最終的に正しい GitHub の zip が保存されること。
  it('removes a checksum-invalid OSS archive before falling back', async () => {
    const expectedOssBytes = Buffer.from('expected-oss-archive');
    const corruptOssBytes = Buffer.alloc(expectedOssBytes.byteLength, 0x78);
    const githubBytes = Buffer.from('github-archive');
    const ossManifest = manifestForBytes('0.1.0', expectedOssBytes);
    const githubManifest = manifestForBytes('0.2.0', githubBytes);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(ossManifest))
      .mockResolvedValueOnce(
        new Response(corruptOssBytes, {
          headers: { 'content-length': String(corruptOssBytes.byteLength) },
        }),
      )
      .mockResolvedValueOnce(Response.json(githubManifest))
      .mockResolvedValueOnce(
        new Response(githubBytes, {
          headers: { 'content-length': String(githubBytes.byteLength) },
        }),
      );
    const directory = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'live-host-download-test-'),
    );
    const destination = path.join(directory, 'host.zip');

    try {
      const release = await downloadLiveHostRelease(
        'arm64',
        destination,
        () => {},
        fetchImpl,
      );
      expect(release.manifest).toEqual(githubManifest);
      await expect(fsp.readFile(destination)).resolves.toEqual(githubBytes);
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】両方の取得先が失敗したら、それぞれの失敗理由をまとめたエラー（errors 配列を持つ AggregateError 風）を投げ、
  // 中途半端な保存先ファイルを残さないこと（ENOENT）。
  it('reports both source failures and removes the destination', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 503 }));
    const directory = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'live-host-download-test-'),
    );
    const destination = path.join(directory, 'host.zip');

    try {
      await expect(
        downloadLiveHostRelease('arm64', destination, () => {}, fetchImpl),
      ).rejects.toMatchObject({
        message:
          'Qwen Live Host download failed. OSS: Live Host manifest download failed (503). GitHub: Live Host manifest download failed (503).',
        errors: [
          { message: 'OSS: Live Host manifest download failed (503).' },
          { message: 'GitHub: Live Host manifest download failed (503).' },
        ],
      });
      await expect(fsp.stat(destination)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】マニフェスト取得（5 分）と zip ダウンロード（60 分）に、それぞれ別のタイムアウト用 AbortSignal を渡すこと。
  // AbortSignal.timeout を vi.spyOn で差し替え、作られた signal が各 fetch に渡されたかを同一性（toBe）で確認する。
  // finally の mockRestore() で元の AbortSignal.timeout に戻し、他のテストに影響させない。
  it('passes separate bounded signals to manifest and archive requests', async () => {
    const bytes = Buffer.from('signed-live-host-archive');
    const expected = manifestForBytes('0.1.0', bytes);
    const manifestSignal = AbortSignal.abort('manifest');
    const downloadSignal = AbortSignal.abort('download');
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(manifestSignal)
      .mockReturnValueOnce(downloadSignal);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(expected))
      .mockResolvedValueOnce(new Response(bytes));
    const directory = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'live-host-download-test-'),
    );
    const destination = path.join(directory, 'host.zip');

    try {
      await downloadLiveHostRelease('arm64', destination, () => {}, fetchImpl);
      expect(LIVE_HOST_MANIFEST_FETCH_TIMEOUT_MS).toBe(5 * 60 * 1000);
      expect(LIVE_HOST_DOWNLOAD_TIMEOUT_MS).toBe(60 * 60 * 1000);
      expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBe(manifestSignal);
      expect(fetchImpl.mock.calls[1]?.[1]?.signal).toBe(downloadSignal);
    } finally {
      timeout.mockRestore();
      await fsp.rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】codesign の出力から署名を判定: 期待する Team ID の Developer ID 署名だけを受け入れ、
  // 別チームの署名や、Team ID が同じでも ad-hoc 署名（正式な証明書が無い署名）は拒否すること（偽アプリ対策）。
  it('accepts only the Qwen Developer ID team', () => {
    expect(
      isExpectedLiveHostSignature(
        [
          'Authority=Developer ID Application: Alibaba Cloud (Singapore) Private Limited (NF4574S59H)',
          'TeamIdentifier=NF4574S59H',
        ].join('\n'),
      ),
    ).toBe(true);
    expect(
      isExpectedLiveHostSignature(
        'Authority=Developer ID Application: Other\nTeamIdentifier=OTHER12345',
      ),
    ).toBe(false);
    expect(
      isExpectedLiveHostSignature('Signature=adhoc\nTeamIdentifier=NF4574S59H'),
    ).toBe(false);
  });

  // 【補足】マニフェスト検証: 正しいものは受け入れ、プロトコルバージョン違い（incompatible）や
  // 想定外の zip 名（asset）は拒否すること。
  it('accepts only the fixed compatible release manifest', () => {
    expect(parseLiveHostReleaseManifest(manifest())).toEqual(manifest());
    expect(() =>
      parseLiveHostReleaseManifest({
        ...manifest(),
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION + 1,
      }),
    ).toThrow(/incompatible/);
    expect(() =>
      parseLiveHostReleaseManifest({
        ...manifest(),
        assets: {
          ...manifest().assets,
          arm64: { ...manifest().assets.arm64, name: 'other.zip' },
        },
      }),
    ).toThrow(/asset/);
  });

  // 【補足】互換性のあるアプリが既に入っていれば、ダウンロードせずに起動だけすること。
  it('launches an existing verified installation without downloading', async () => {
    const inspectInstalled = vi.fn(async () => ({
      version: '0.1.0',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    }));
    const installLatest = vi.fn();
    const launch = vi.fn(async () => {});
    const installer = new LiveHostInstaller({
      platform: 'darwin',
      architecture: 'arm64',
      inspectInstalled,
      installLatest,
      launch,
    });

    await expect(installer.ensureInstalled()).resolves.toEqual({
      state: 'installed',
      version: '0.1.0',
    });
    expect(installLatest).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledOnce();
  });

  // 【補足】入っているアプリのプロトコルバージョンが古ければ、最新版をインストールし直すこと。
  it('replaces an installed Host with an incompatible protocol', async () => {
    const installLatest = vi.fn(async () => ({
      version: '0.2.0',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    }));
    const installer = new LiveHostInstaller({
      platform: 'darwin',
      architecture: 'arm64',
      inspectInstalled: async () => ({
        version: '0.1.0',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION - 1,
      }),
      installLatest,
      launch: async () => {},
    });

    await expect(installer.ensureInstalled()).resolves.toEqual({
      state: 'installed',
      version: '0.2.0',
    });
    expect(installLatest).toHaveBeenCalledOnce();
  });

  // 【補足】ensureInstalled() が同時に 2 回呼ばれても、インストール処理は 1 回にまとめ（coalesce）、両方が同じ結果を受け取ること。
  // 処理中は getStatus() でダウンロード進捗（progress: 0.5）が見えることも確認する。
  // finish は installLatest が返す Promise の resolve を外に取り出したもので、完了のタイミングをテストから制御する。
  it('coalesces concurrent installs and exposes progress', async () => {
    let finish:
      | ((value: { version: string; protocolVersion: number }) => void)
      | undefined;
    const installLatest = vi.fn(
      async (
        _architecture: 'arm64' | 'x64',
        onStatus: (status: { state: 'downloading'; progress: number }) => void,
      ) => {
        onStatus({ state: 'downloading', progress: 0.5 });
        return await new Promise<{
          version: string;
          protocolVersion: number;
        }>((resolve) => {
          finish = resolve;
        });
      },
    );
    const installer = new LiveHostInstaller({
      platform: 'darwin',
      architecture: 'x64',
      inspectInstalled: async () => undefined,
      installLatest,
      launch: async () => {},
    });

    const first = installer.ensureInstalled();
    const second = installer.ensureInstalled();
    await vi.waitFor(() => {
      expect(installer.getStatus()).toEqual({
        state: 'downloading',
        progress: 0.5,
      });
    });
    finish?.({
      version: '0.1.0',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    });
    await expect(first).resolves.toMatchObject({ state: 'installed' });
    await expect(second).resolves.toMatchObject({ state: 'installed' });
    expect(installLatest).toHaveBeenCalledOnce();
  });

  // 【補足】macOS 以外（linux）は再試行しても無駄なので retryable: false、非対応アーキテクチャ（ia32）は retryable: true の
  // エラーになること。メッセージは言語非依存の形式で保持され、displayLiveMessage で英語・中国語に翻訳できることも確認する。
  it('fails closed on unsupported platforms and architectures', async () => {
    const installLatest = vi.fn();
    const linux = new LiveHostInstaller({
      platform: 'linux',
      architecture: 'x64',
      installLatest,
    });
    await expect(linux.ensureInstalled()).resolves.toMatchObject({
      state: 'error',
      retryable: false,
    });
    expect(displayLiveMessage('zh-CN', linux.getStatus().message ?? '')).toBe(
      'Qwen Live Host 仅支持 macOS。',
    );

    const unsupported = new LiveHostInstaller({
      platform: 'darwin',
      architecture: 'ia32',
      inspectInstalled: async () => undefined,
      installLatest,
    });
    await expect(unsupported.ensureInstalled()).resolves.toMatchObject({
      state: 'error',
      retryable: true,
    });
    expect(
      displayLiveMessage('en', unsupported.getStatus().message ?? ''),
    ).toContain('architecture ia32');
    expect(
      displayLiveMessage('zh-CN', unsupported.getStatus().message ?? ''),
    ).toContain('不支持 ia32 架构');
    expect(installLatest).not.toHaveBeenCalled();
  });

  // 【補足】インストール失敗（チェックサム不一致など）は、ネットワーク等の一時的な原因もあり得るため再試行可能なエラーとして返すこと。
  it('keeps an installation failure retryable', async () => {
    const installer = new LiveHostInstaller({
      platform: 'darwin',
      architecture: 'arm64',
      inspectInstalled: async () => undefined,
      installLatest: async () => {
        throw new Error('checksum verification failed');
      },
      launch: async () => {},
    });

    await expect(installer.ensureInstalled()).resolves.toEqual({
      state: 'error',
      message: 'checksum verification failed',
      retryable: true,
    });
  });
});

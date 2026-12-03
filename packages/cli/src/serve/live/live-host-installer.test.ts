/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-host-installer.ts のユニットテスト。macOS 用ネイティブアプリ
// 「Qwen Live Host」（Live 機能でマイク/スピーカー/画面を扱う常駐アプリ）の配布物取得とインストール制御を検証する。
// - downloadLiveHostRelease(): マニフェスト取得 → 本体 zip のダウンロードを OSS（阿里雲）→ GitHub の順に試し、
//   チェックサム不一致や HTTP エラー時にフォールバックすること。fetch は vi.fn で差し替え、ネットワークには出ない。
// - isExpectedLiveHostSignature() / parseLiveHostReleaseManifest(): 署名とマニフェストの厳格な検証。
// - LiveHostInstaller: inspectInstalled / installLatest / launch を注入して、実際のインストールや起動を
//   行わずに状態遷移（installed / downloading / error）だけを確認する。
// 本番では live-setup-controller.ts の Live セットアップ処理から ensureInstalled() が呼ばれる。
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';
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

// 【補足】ダミーの SHA-256（16 進 64 文字）。形式チェックだけを通すための値。
const sha = 'a'.repeat(64);

// 【補足】正しい形のリリースマニフェスト（配布物の目録）を作る。schemaVersion・プロトコル版・バンドル ID・
// アーキテクチャ別（arm64 = Apple Silicon、x64 = Intel）の zip 名・サイズ・SHA-256 を持つ。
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

// 【補足】実際のダウンロード内容 bytes に合わせて、サイズと SHA-256 を本物の値にしたマニフェストを作る。
// ダウンロード後の検証を通過させたいテストで使う。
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
  // 【補足】配布元 URL の組み立て規則を固定する。マニフェストも本体も [OSS, GitHub] の順で返す。
  // OSS は latest/ と v<version>/ のディレクトリ構成、GitHub は live-host-latest タグ直下に置く。
  // URL が変わると既存の配布物を取得できなくなるため、文字列を直接検証している。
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

  // 【補足】フォールバック時の組み合わせを検証する。fetch の応答を呼び出し順に用意:
  // 1. OSS マニフェスト（v0.1.0）→ 成功  2. OSS 本体 → 503 で失敗
  // 3. GitHub マニフェスト（v0.2.0）→ 成功  4. GitHub 本体 → 成功
  // ポイントは「GitHub の本体は GitHub のマニフェスト（v0.2.0）で検証する」こと。OSS のマニフェストと
  // GitHub の本体を混ぜると、バージョンやチェックサムが食い違って誤判定するため、必ず同じ配布元の組で使う。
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

  // 【補足】OSS からダウンロードした zip のサイズは正しいが中身が壊れている（SHA-256 不一致）場合、
  // その壊れたファイルを捨てて GitHub にフォールバックし、最終的に GitHub の正しい内容が残ることを確認する。
  // 改ざん・破損した配布物をインストールしないための検証。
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

  // 【補足】OSS も GitHub も失敗した場合、両方の失敗理由をメッセージと errors 配列（AggregateError）に
  // 含めて報告し、途中までのダウンロード先ファイルは残さない（ENOENT）ことを確認する。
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

  // 【補足】マニフェスト取得（5 分）と本体ダウンロード（60 分）に、別々のタイムアウト付き中断シグナル
  // （AbortSignal.timeout）を使うことを確認する。AbortSignal.timeout をスパイして目印のシグナルを返させ、
  // それぞれの fetch に正しいものが渡ったかを比較する。共通のシグナルだと小さなマニフェスト取得に
  // 1 時間待ってしまう、あるいは大きな zip が 5 分で打ち切られる、という問題が起きる。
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

  // 【補足】codesign の出力（Authority / TeamIdentifier 行）を判定する。期待する Developer ID と Team ID の
  // 両方が揃ったときだけ true。別チームの署名や、ad-hoc 署名（正式な証明書なし）で Team ID だけ一致する場合は拒否する。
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

  // 【補足】マニフェストの検証: 正しいものはそのまま返し、プロトコル版が違う（incompatible）ものや、
  // アセット名が決められた名前でないもの（任意のファイルを取得させる誘導の防止）は例外にする。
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

  // 【補足】互換なアプリが既にインストール済みなら、ダウンロード（installLatest）せずに起動だけ行う。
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

  // 【補足】インストール済みアプリのプロトコル版が古い（非互換）場合は、最新版をインストールし直す。
  // デーモンと Host アプリの通信仕様が合わないと Live 機能が動かないため。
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

  // 【補足】ensureInstalled() を同時に 2 回呼んでも、インストール処理は 1 回だけ実行され、
  // 両方の呼び出しが同じ結果を受け取る（実行中の Promise を共有する coalescing）。
  // installLatest は進捗 50% を通知した後、finish が呼ばれるまで完了しない Promise を返す。
  // その間 getStatus() で進捗（downloading / 0.5）が見えることも確認する。
  // vi.waitFor は条件が満たされるまで期待値の評価を繰り返すユーティリティ（非同期の反映待ち）。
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

  // 【補足】未対応環境では何もインストールせずエラー状態を返す（fail closed）:
  // - macOS 以外（linux）→ retryable=false（再試行しても無駄なので UI に再試行ボタンを出さない想定）。
  // - 未対応 CPU（ia32 = 32bit x86）→ retryable=true（【推測】実装上、アーキテクチャ判定の例外は
  //   一般的なエラーと同じ catch で再試行可能として扱われるため）。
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
    expect(installLatest).not.toHaveBeenCalled();
  });

  // 【補足】インストール中の失敗（例: チェックサム検証失敗）は例外として投げず、
  // state='error'・retryable=true の状態として返す。一時的なネットワーク障害などは再試行で直りうるため。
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

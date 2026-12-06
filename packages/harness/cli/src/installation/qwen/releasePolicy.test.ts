/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createQwenReleasePolicy, qwenVersion } from './releasePolicy.js';
import {
  fetchManifest,
  fetchVersionManifest,
  pickFile,
} from '../update/manifest.js';
import { detectMusl } from '../install/systemInfo.js';

// 【補足】このファイルの役割: qwen/releasePolicy.ts（Qwen 製品の ReleasePolicy 実装と
// バージョン検証 qwenVersion()）の単体テスト。「どの版・どの実行ファイルを選ぶか」と、
// 外部から取得したマニフェスト（配布物の一覧 JSON）を厳しく検証することを確認する。
// ネットワーク取得（fetchManifest / fetchVersionManifest）とファイル選択（pickFile）、
// musl 判定（detectMusl）はモックし、OS/CPU は process.platform / arch を偽装して切り替える。

// 【補足】detectMusl は Linux の libc が musl（Alpine 等）かどうかを返す関数。既定は false（glibc）。
vi.mock('../install/systemInfo.js', () => ({ detectMusl: vi.fn(() => false) }));
vi.mock('../update/manifest.js', () => ({
  fetchManifest: vi.fn(),
  fetchVersionManifest: vi.fn(),
  pickFile: vi.fn(),
}));
// 【補足】マニフェスト内の 1 ファイル分のエントリー（macOS arm64 向け、Bun ランタイム）の雛形。
// 各テストでスプレッド構文 `{ ...file, os: ... }` を使い、一部だけ変えた派生データを作る。
const file = {
  os: 'darwin',
  arch: 'arm64',
  runtime: 'bun' as const,
  sha256: 'a'.repeat(64),
  url: 'https://example.test/qwen.tar.gz',
};
const manifest = { latest: '1.0.1', published_at: '', files: [file] };
const originalPlatform = process.platform;
const originalArch = process.arch;
// 【補足】既定の実行環境を macOS arm64 に偽装し、マニフェスト取得は常に上の manifest を返し、
// pickFile は先頭のファイルを選ぶようにしておく。afterEach で本物の platform / arch に戻す。
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'arch', { value: 'arm64' });
  vi.clearAllMocks();
  vi.mocked(detectMusl).mockReturnValue(false);
  vi.mocked(fetchManifest).mockResolvedValue(manifest);
  vi.mocked(fetchVersionManifest).mockResolvedValue(manifest);
  vi.mocked(pickFile).mockImplementation((files) => files[0] ?? null);
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  Object.defineProperty(process, 'arch', { value: originalArch });
});
describe('Qwen release policy', () => {
  it.each(['x64', 'arm64'])(
    'selects the Windows %s ZIP using the common selector',
    async (arch) => {
      // 【補足】Windows では共通の選択関数 pickFileForPlatform（本物を vi.importActual で取得）を使い、
      // x64 / arm64 それぞれに対応する ZIP が選ばれること。Windows ビルド 19045 は
      // min_windows_build（17763）以上なので対象になる。
      const { pickFileForPlatform } = await vi.importActual<
        typeof import('../update/manifest.js')
      >('../update/manifest.js');
      const windows = ['x64', 'arm64'].map((arch) => ({
        ...file,
        os: 'windows',
        arch,
        min_windows_build: 17763,
        url: `https://example.test/qwen-windows-${arch}.zip`,
      }));
      vi.mocked(fetchManifest).mockResolvedValue({
        ...manifest,
        files: [file, ...windows],
      });
      vi.mocked(pickFile).mockImplementation((files) =>
        pickFileForPlatform(files, 'win32', arch, 19045),
      );
      const selected = await createQwenReleasePolicy({
        baseURL: 'https://example.test',
      }).resolve('update');
      await expect(selected.getArtifact()).resolves.toMatchObject({
        os: 'windows',
        arch,
        runtime: 'bun',
      });
    },
  );
  // 【補足】Windows ビルド 14393（Windows 10 1607 相当）は min_windows_build 17763 未満なので、
  // 該当する実行ファイルが無いとして 'no Qwen binary' エラーになること。
  it('does not select the unsupported legacy Windows line', async () => {
    const { pickFileForPlatform } = await vi.importActual<
      typeof import('../update/manifest.js')
    >('../update/manifest.js');
    const windows = {
      ...file,
      os: 'windows',
      arch: 'x64',
      min_windows_build: 17763,
      url: 'https://example.test/qwen.zip',
    };
    vi.mocked(fetchManifest).mockResolvedValue({
      ...manifest,
      files: [windows],
    });
    vi.mocked(pickFile).mockImplementation((files) =>
      pickFileForPlatform(files, 'win32', 'x64', 14393),
    );
    await expect(
      createQwenReleasePolicy({ baseURL: 'https://example.test' }).resolve(
        'install',
      ),
    ).rejects.toThrow('no Qwen binary');
  });
  it.each([
    '1.0.0-01',
    '1.0.0 ',
    '1.0.0?query',
    '../1.0.0',
    'garbage',
  ])('rejects invalid version %s', (version) => {
    // 【補足】SemVer として不正（プレリリースの数値に先頭ゼロ）、余分な空白、クエリ文字列、
    // パス区切り（../ によるディレクトリトラバーサルの危険）、無意味な文字列はすべて拒否すること。
    // 版はファイル名や URL の一部に使われるため、厳密な検証が安全上重要。
    expect(() => qwenVersion(version)).toThrow();
  });
  it.each(['0.26.9', '1.2.3', '2.0.0-beta.1+build.7'])(
    // 【補足】先頭の "v" を外して正規化すること（0.x、通常版、プレリリース + ビルドメタデータ）。
    'normalizes a valid version %s',
    (version) => expect(qwenVersion(`v${version}`)).toBe(version),
  );
  // 【補足】nightly などのプレリリース版を指定した場合、install / update / rollback のどの操作でも
  // その版が許可・選択されること。install / update ではバージョン指定のマニフェストを取得する。
  it('resolves prereleases from the configured source for every operation', async () => {
    const version = '1.0.0-nightly.20261104.12345.gabcdef123456';
    vi.mocked(fetchVersionManifest).mockResolvedValue({
      ...manifest,
      latest: version,
    });
    const policy = createQwenReleasePolicy({
      baseURL: 'https://example.test',
      version,
    });
    for (const operation of ['install', 'update', 'rollback'] as const) {
      expect(policy.allows(version, operation)).toBe(true);
      expect((await policy.resolve(operation)).version).toBe(version);
    }
    expect(fetchVersionManifest).toHaveBeenCalledWith(
      'https://example.test',
      version,
    );
  });
  it.each([
    ['x64', false, 'x64'],
    ['x64', true, 'x64-musl'],
    ['arm64', false, 'arm64'],
    ['arm64', true, 'arm64-musl'],
  ] as const)(
    'selects Linux %s with musl=%s as %s regardless of a legacy baseline entry',
    async (arch, musl, expected) => {
      // 【補足】Linux では pickFile を使わず、os と arch（musl 環境なら "-musl" 付き）の完全一致で選ぶこと。
      // 古い CPU 向けの "x64-baseline" エントリーがマニフェストに残っていても選ばれないことも確認する。
      Object.defineProperty(process, 'platform', { value: 'linux' });
      Object.defineProperty(process, 'arch', { value: arch });
      vi.mocked(detectMusl).mockReturnValue(musl);
      const linux = ['x64-baseline', 'x64', 'x64-musl', 'arm64', 'arm64-musl']
        .map((arch) => ({ ...file, os: 'linux', arch }));
      vi.mocked(fetchManifest).mockResolvedValue({
        ...manifest,
        files: [file, ...linux],
      });
      const selected = await createQwenReleasePolicy({
        baseURL: 'https://example.test',
      }).resolve('update');
      await expect(selected.getArtifact()).resolves.toMatchObject({
        os: 'linux',
        arch: expected,
      });
      expect(pickFile).not.toHaveBeenCalled();
    },
  );
  // 【補足】rollback の resolve() 自体はネットワークに触れず、getArtifact() が呼ばれた
  // （＝ローカルに対象版が無くダウンロードが必要になった）ときに初めて、その版のマニフェストを取得すること。
  it('does not query the network to select a local rollback', async () => {
    const policy = createQwenReleasePolicy({
      baseURL: 'https://example.test',
      version: '0.26.9',
    });
    vi.mocked(fetchVersionManifest).mockResolvedValue({
      ...manifest,
      latest: '0.26.9',
    });
    const selected = await policy.resolve('rollback');
    expect(fetchVersionManifest).not.toHaveBeenCalled();
    expect(fetchManifest).not.toHaveBeenCalled();
    await expect(selected.getArtifact()).resolves.toEqual(file);
    expect(fetchVersionManifest).toHaveBeenCalledWith(
      'https://example.test',
      '0.26.9',
    );
    expect(policy.allows('0.26.9', 'rollback')).toBe(true);
  });
  // 【補足】直前の更新記録を使う暗黙のロールバック（--to なし）は、1.x 系の、より古い、同じリリース
  // チャネル（nightly かどうか）の版に限ること。alpha → 正式版の記録は戻せるが、0.x への記録や
  // nightly → 正式版の記録は '--to' を案内するエラーにする。いずれもネットワークは使わない。
  it('limits implicit rollback to an earlier 1.x version in the same channel', async () => {
    const policy = createQwenReleasePolicy({ baseURL: 'https://example.test' });
    await expect(
      policy.resolve('rollback', {
        fromVersion: '1.0.0-alpha.1',
        toVersion: '1.0.0',
      }),
    ).resolves.toMatchObject({ version: '1.0.0-alpha.1' });
    for (const fromVersion of [
      '0.26.9',
      '1.0.0-nightly.20261109.123.gabcdef123456',
    ]) {
      await expect(
        policy.resolve('rollback', {
          fromVersion,
          toVersion: '1.0.0',
        }),
      ).rejects.toThrow('--to');
    }
    expect(fetchVersionManifest).not.toHaveBeenCalled();
  });
  // 【補足】install は npm レジストリではなく配布元のマニフェストから最新版を決めること。
  // force（--force）指定時は reuseLocal=false で、ローカルにある同じ版も再ダウンロードさせる。
  it('uses manifests, not npm, and disables reuse for force install', async () => {
    const policy = createQwenReleasePolicy({
      baseURL: 'https://example.test',
      force: true,
    });
    const selected = await policy.resolve('install');
    expect(selected.version).toBe('1.0.1');
    expect(selected.reuseLocal).toBe(false);
    expect(fetchManifest).toHaveBeenCalledOnce();
  });
  // 【補足】マニフェストの latest が不正な版文字列（パス風など）なら拒否すること。
  it('rejects a malformed version in the latest manifest', async () => {
    vi.mocked(fetchManifest).mockResolvedValue({
      ...manifest,
      latest: '../1.0.0',
    });
    await expect(
      createQwenReleasePolicy({ baseURL: 'https://example.test' }).resolve(
        'update',
      ),
    ).rejects.toThrow('Invalid Qwen version');
  });
  it.each([
    { ...file, sha256: '' },
    { ...file, runtime: 'node-sea' as const },
    { ...file, url: 'http://example.test/qwen.tar.gz' },
    { ...file, url: 'file:///tmp/qwen' },
  ])('rejects invalid release metadata', async (invalid) => {
    // 【補足】SHA256 が空、runtime が Bun 以外（旧 Node SEA 形式）、平文 HTTP の URL、file:// URL といった
    // 不正・危険なメタデータを持つ成果物は 'metadata' エラーで拒否すること（改ざんやダウングレード攻撃の防止）。
    vi.mocked(fetchManifest).mockResolvedValue({
      ...manifest,
      files: [invalid],
    });
    await expect(
      createQwenReleasePolicy({ baseURL: 'https://example.test' }).resolve(
        'update',
      ),
    ).rejects.toThrow('metadata');
  });
});

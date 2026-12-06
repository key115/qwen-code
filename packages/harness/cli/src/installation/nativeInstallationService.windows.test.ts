/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  lstat,
  rm,
  rename,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNativeInstallation } from './nativeInstallationService.js';
import { downloadFile } from './update/manifest.js';

// 【補足】このファイルの役割: nativeInstallationService.ts の Windows 固有の振る舞いを、
// process.platform を 'win32' に偽装して（実行ホストは Linux/macOS でも）検証するテスト。
// Windows では次の制約があるため、それぞれの回避策が働くことを確認する:
// - シンボリックリンク作成に特権が必要（EPERM）→ 起動用エントリーは実体コピーで置く。
// - 実行中の .exe は削除できない（EPERM）→ いったん `<名前>.old.<…>` へリネームしてから置き換える。
// - 配布物は ZIP 形式 → 共通の Windows 向け展開処理で取り出す。

// 【補足】vi.hoisted() で作った値は、巻き上げられる vi.mock() のファクトリー内からも参照できる。
// entry は起動用エントリー（qwen.exe）のパス、busy=true は「そのファイルが実行中で削除できない」状態を表す。
const mocks = vi.hoisted(() => ({ entry: '', busy: false }));
// 【補足】fs/promises の部分モック:
// - symlink: 常に EPERM（Windows で開発者モード/管理者権限がない状況を再現）。
// - rename: 本物を呼ぶが、呼び出しを記録して検証できるよう vi.fn で包む。
// - unlink: busy のときだけ 1 回 EPERM を投げる（実行中の exe を消そうとして失敗する状況）。
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    symlink: vi.fn(async () => {
      throw Object.assign(new Error('no symlink privilege'), { code: 'EPERM' });
    }),
    rename: vi.fn(fs.rename),
    unlink: vi.fn(async (path: string) => {
      if (path === mocks.entry && mocks.busy) {
        mocks.busy = false;
        throw Object.assign(new Error('running executable'), { code: 'EPERM' });
      }
      return fs.unlink(path);
    }),
  };
});
// 【補足】ネットワークに出ないよう downloadFile だけモックする。
vi.mock('./update/manifest.js', async (original) => ({
  ...(await original<typeof import('./update/manifest.js')>()),
  downloadFile: vi.fn(),
}));

const platform = process.platform;
let directory: string;
const payload = 'verified next executable';
// 【補足】各テストの前に、現在有効な qwen.exe とインストール元マーカーを持つ一時ディレクトリを作り、
// downloadFile は payload を書くだけにし、OS を win32 に偽装する。afterEach で元に戻す。
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'qwen-windows-service-'));
  mocks.entry = join(directory, 'qwen.exe');
  mocks.busy = false;
  await writeFile(mocks.entry, 'active executable');
  await writeFile(join(directory, '.qwen-install-resource'), 'curl-bash\n');
  vi.mocked(downloadFile).mockImplementation(async (_url, destination) => {
    await writeFile(destination, payload);
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: platform });
  await rm(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

// 【補足】テスト用サービスを作るヘルパー。binDir と起動用エントリーが同じディレクトリにある
// （Windows のネイティブ配置と同じ構成）。archive を渡すと、その URL / SHA256 の成果物を選択させる。
function service(version = '1.0.1', archive?: { url: string; sha256: string }) {
  return createNativeInstallation({
    paths: { binaryName: 'qwen', binDir: directory, linkPath: mocks.entry },
    keepVersions: 3,
    policy: {
      allows: () => true,
      resolve: async () => ({
        version,
        reuseLocal: true,
        getArtifact: async () => ({
          os: 'windows',
          arch: 'x64',
          url: archive?.url ?? 'https://fixture.test/qwen.bin',
          sha256:
            archive?.sha256 ??
            createHash('sha256').update(payload).digest('hex'),
        }),
      }),
    },
  });
}

// 【補足】実行中の qwen.exe を更新するシナリオ: 削除が EPERM で失敗したら `.old.` 付きの名前へ
// リネームして退避し、シンボリックリンクが使えないのでコピーで新しい内容を置くこと。
// 版ごとのファイル qwen-1.0.1.exe も作られ、インストール元マーカーは変わらないこと。
it('updates a running Windows entry by renaming the busy file and falling back to a copy', async () => {
  mocks.busy = true;
  await service().update();
  expect(await readFile(mocks.entry, 'utf8')).toBe(payload);
  expect((await lstat(mocks.entry)).isSymbolicLink()).toBe(false);
  expect(await readFile(join(directory, 'qwen-1.0.1.exe'), 'utf8')).toBe(
    payload,
  );
  expect(
    vi
      .mocked(rename)
      .mock.calls.some(
        ([from, to]) =>
          from === mocks.entry && String(to).startsWith(`${mocks.entry}.old.`),
      ),
  ).toBe(true);
  expect(
    await readFile(join(directory, '.qwen-install-resource'), 'utf8'),
  ).toBe('curl-bash\n');
});

// 【補足】ローカルにある qwen-1.0.0.exe へのロールバックは、ダウンロードせず、version.txt も
// 書き換えずに行えること。
it('rolls back to a local .exe without a download or rewriting the existing version file', async () => {
  await writeFile(join(directory, 'qwen-1.0.0.exe'), 'previous executable');
  await writeFile(join(directory, 'version.txt'), '1.0.1\n');
  await expect(service('1.0.0').rollback()).resolves.toMatchObject({
    reused: true,
  });
  expect(await readFile(mocks.entry, 'utf8')).toBe('previous executable');
  expect(downloadFile).not.toHaveBeenCalled();
  expect(await readFile(join(directory, 'version.txt'), 'utf8')).toBe(
    '1.0.1\n',
  );
});

// 【補足】ダウンロード内容の SHA256 が一致しない場合、現在の qwen.exe に一切手を付けないこと。
it('keeps the active Windows entry when the downloaded payload fails checksum verification', async () => {
  vi.mocked(downloadFile).mockImplementationOnce(async (_url, destination) => {
    await writeFile(destination, 'corrupted');
  });
  await expect(service().update()).rejects.toThrow('SHA256 mismatch');
  expect(await readFile(mocks.entry, 'utf8')).toBe('active executable');
});

// 【補足】実際の zip コマンドで作った ZIP を成果物として渡し、Windows 向けの展開経路で
// qwen.exe を取り出して配置できることを確認する（zip コマンドが使える環境が前提）。
it('extracts a real Windows ZIP through the shared Windows archive path', async () => {
  const source = join(directory, 'zip-payload');
  await mkdir(source);
  await writeFile(join(source, 'qwen.exe'), payload);
  const archivePath = join(directory, 'fixture.zip');
  // Only the archive tool runs on the actual host; native service selection is Windows.
  // 実際のホスト上で動かすのはアーカイブツールのみ。ネイティブサービスの選択は Windows として行う。
  Object.defineProperty(process, 'platform', { value: platform });
  execFileSync('zip', ['-jq', archivePath, join(source, 'qwen.exe')]);
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const bytes = await readFile(archivePath);
  vi.mocked(downloadFile).mockImplementationOnce(async (_url, destination) => {
    await writeFile(destination, bytes);
  });
  await service('1.0.1', {
    url: 'https://fixture.test/qwen-windows-x64.zip',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }).update();
  expect(await readFile(mocks.entry, 'utf8')).toBe(payload);
});

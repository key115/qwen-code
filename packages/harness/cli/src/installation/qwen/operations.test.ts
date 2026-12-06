/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  mkdir,
  writeFile,
  symlink,
  rm,
  readFile,
  realpath,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQwenInstallation } from './operations.js';

// 【補足】このファイルの役割: qwen/operations.ts の createQwenInstallation()（Qwen 製品としての
// install / update / rollback / isPaused / configurePath の窓口）の単体テスト。
// 共通のネイティブ処理（nativeInstallationService.ts）はモックにし、operations.ts が担う
// 製品固有の判断を検証する:
// - ロック内でのバージョン選択と、進捗イベントの転送
// - npm / Homebrew 版のインストールを奪わない（ネイティブ版のときだけ処理する）
// - 古い実行中プロセスが、別プロセスで更新済みの新しい版を上書きしない
// - ロールバック後の自動更新一時停止（pause ファイル）の書き込み・解除・ロック後の再確認
// - Windows ではコピー配置の qwen.exe を `--version` で起動して現在版を調べる（その安全策を含む）

// 【補足】各モックの意味:
// - directory: テストごとの一時ディレクトリ（~/.qwen の代わり）
// - manager: 検出されるインストール方法（'binary' = ネイティブ版、'npm' など）
// - running: 現在実行中の qwen の版（getVersion() の戻り値）
// - native / install / update / rollback / cleanup: 共通サービスとそのメソッド
// - acquire / release: 更新ロックの取得・解放
// - probe: Windows で qwen.exe --version を実行する execFile（promisify 版）
// - pathDenied: true なら qwen.exe の realpath が EACCES で失敗する
// - windowsPath / unixPath: OS ごとの PATH 設定処理
const mocks = vi.hoisted(() => ({
  directory: '',
  manager: 'binary',
  running: '1.0.0',
  native: vi.fn(),
  install: vi.fn(),
  update: vi.fn(),
  rollback: vi.fn(),
  cleanup: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  probe: vi.fn(),
  pathDenied: false,
  windowsPath: vi.fn(),
  unixPath: vi.fn(),
}));
vi.mock('@qwen-code/core', async (original) => ({
  ...(await original<typeof import('@qwen-code/core')>()),
  getVersion: async () => mocks.running,
  isStandaloneBinary: () => true,
}));
vi.mock('../source.js', async (original) => ({
  ...(await original<typeof import('../source.js')>()),
  createInstallationSource: () => ({
    getInstallationInfo: async () => ({ packageManager: mocks.manager }),
  }),
}));
vi.mock('../update/updateLock.js', () => ({
  createUpdateLock: () => ({
    acquireLock: mocks.acquire,
    releaseLock: mocks.release,
  }),
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    realpath: async (path: string) => {
      if (
        mocks.pathDenied &&
        path === join(mocks.directory, 'versions/qwen.exe')
      )
        throw Object.assign(new Error('entry access denied'), {
          code: 'EACCES',
        });
      return fs.realpath(path);
    },
  };
});
// 【補足】operations.ts は promisify(execFile) で execFile を Promise 化して使う。
// promisify は関数に [promisify.custom] シンボルのプロパティがあればそれを返す仕様なので、
// そこに mocks.probe を仕込み、Promise 版の呼び出しを直接モックしている。
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.probe }),
  };
});
vi.mock('../install/pathConfigWindows.js', () => ({
  configurePATHWindows: mocks.windowsPath,
}));
vi.mock('../install/pathConfig.js', () => ({
  configurePATHUnix: mocks.unixPath,
}));
vi.mock('../nativeInstallationService.js', () => ({
  createNativeInstallation: mocks.native,
}));
// 【補足】配置先をすべて一時ディレクトリ配下に向ける。Windows では起動用エントリー qwen.exe を
// 版ディレクトリ（versions）に直接置き、それ以外では bin/qwen をシンボリックリンクにする構成。
vi.mock('./paths.js', () => ({
  getQwenReleaseBaseURL: () => 'https://qwen.example.test/1.x',
  getQwenPaths: () => ({
    dataDir: mocks.directory,
    binaryName: 'qwen',
    binDir: join(mocks.directory, 'versions'),
    linkPath:
      process.platform === 'win32'
        ? join(mocks.directory, 'versions/qwen.exe')
        : join(mocks.directory, 'bin/qwen'),
    pauseFile: join(mocks.directory, 'pause'),
    lockFile: join(mocks.directory, 'lock'),
  }),
}));
// 【補足】配布元のマニフェスト取得をモックし、最新版を常に 1.0.1 として返す。
vi.mock('../update/manifest.js', async (original) => ({
  ...(await original<typeof import('../update/manifest.js')>()),
  fetchManifest: async () => ({
    latest: '1.0.1',
    files: [
      {
        os: process.platform === 'win32' ? 'windows' : process.platform,
        arch: process.arch,
        runtime: 'bun',
        url: 'https://qwen.example.test/1.x/releases/1.0.1/qwen.tar.gz',
        sha256: 'a'.repeat(64),
      },
    ],
  }),
}));
const originalPlatform = process.platform;
beforeEach(async () => {
  mocks.directory = await mkdtemp(join(tmpdir(), 'qwen-operations-'));
  await mkdir(join(mocks.directory, 'bin'));
  await mkdir(join(mocks.directory, 'versions'));
  mocks.manager = 'binary';
  mocks.running = '1.0.0';
  mocks.pathDenied = false;
  mocks.probe.mockResolvedValue({ stdout: '1.0.0\n', stderr: '' });
  mocks.windowsPath.mockResolvedValue({ modified: true, method: 'registry' });
  mocks.unixPath.mockResolvedValue({ modified: false });
  mocks.acquire.mockResolvedValue('lock');
  mocks.native.mockReturnValue({
    install: mocks.install,
    update: mocks.update,
    rollback: mocks.rollback,
    cleanup: mocks.cleanup,
  });
  mocks.install.mockResolvedValue({ version: '1.0.1', reused: false });
  mocks.rollback.mockResolvedValue({ version: '1.0.0', reused: true });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  await rm(mocks.directory, { recursive: true, force: true });
  vi.clearAllMocks();
});
// 【補足】OS 共通（実行ホストの OS のまま）の製品オーケストレーションの検証。
describe('Qwen product orchestration', () => {
  // 【補足】ロック取得後に選んだ版（1.0.0 → 1.0.1）が、共通サービスの update() 実行前に
  // onUpdateAvailable で通知されること。共通サービスが出した進捗イベントが onNativeEvent へ
  // そのまま転送されること（`qwen update` の進捗表示に使われる）。
  it('reports the version selected under the lock and forwards native events', async () => {
    const onUpdateAvailable = vi.fn();
    const onNativeEvent = vi.fn();
    const event = { stage: 'download', phase: 'start' };
    mocks.update.mockImplementationOnce(async () => {
      expect(onUpdateAvailable).toHaveBeenCalledWith('1.0.0', '1.0.1');
      mocks.native.mock.calls[0][0].events(event);
    });
    await createQwenInstallation().update({
      onUpdateAvailable,
      onNativeEvent,
    });
    expect(onNativeEvent).toHaveBeenCalledWith(event);
  });

  // 【補足】版を指定しない `qwen rollback` は { previous: true }（1 つ前のローカル版）として
  // 共通サービスに渡し、成功後は自動更新を一時停止状態にすること。
  it('uses the previous local version and pauses updates for a bare rollback', async () => {
    const installation = createQwenInstallation();
    await expect(installation.rollback()).resolves.toMatchObject({
      version: '1.0.0',
    });
    expect(mocks.rollback).toHaveBeenCalledWith({ previous: true });
    expect(await installation.isPaused()).toBe(true);
  });

  // 【補足】SemVer ではプレリリース（1.0.0-nightly...）は 1.0.0 より古いので、ロールバック先として
  // 許可されること。一方、現在と同じ 1.0.0 へのロールバックは「older（より古い版）でない」として
  // 共通サービスを呼ぶ前に拒否されること（native は 1 回しか作られない）。
  it('rolls back to an older prerelease and writes the pause', async () => {
    mocks.running = '1.0.0';
    const target = '1.0.0-nightly.20261104.9.gffffffffffff';
    mocks.rollback.mockResolvedValueOnce({ version: target, reused: true });
    const installation = createQwenInstallation();
    await expect(installation.rollback(target)).resolves.toMatchObject({
      version: target,
    });
    expect(await installation.isPaused()).toBe(true);
    const policy = mocks.native.mock.calls[0][0].policy;
    expect(policy.allows(target, 'rollback')).toBe(true);
    await expect(installation.rollback('1.0.0')).rejects.toThrow('older');
    expect(mocks.native).toHaveBeenCalledOnce();
  });
  // 【補足】npm で入れた qwen ではネイティブ更新を行わず案内付きのエラーにし、
  // 失敗時でもロックを必ず解放すること（finally での解放の確認）。
  it('does not take over a package-manager installation and always releases the lock', async () => {
    mocks.manager = 'npm';
    await expect(createQwenInstallation().update()).rejects.toThrow(
      'Native updates require a native installation (detected: npm). Use the original package manager, or reinstall with the Qwen native installer.',
    );
    expect(mocks.native).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith('lock');
  });
  // 【補足】実行中は 1.0.0 だが、起動用エントリーは既に別プロセスによって 1.0.2 に更新済みの場合、
  // 現在の版を 1.0.2 とみなし、最新 1.0.1 への「更新」（実質ダウングレード）を行わないこと。
  it('does not let an old running session replace an already newer entry', async () => {
    const active = join(mocks.directory, 'versions/qwen-1.0.2');
    await writeFile(active, 'fixture');
    await symlink(active, join(mocks.directory, 'bin/qwen'));
    const onUpdateAvailable = vi.fn();
    await expect(
      createQwenInstallation().update({ onUpdateAvailable }),
    ).resolves.toEqual({
      version: '1.0.2',
      changed: false,
    });
    expect(onUpdateAvailable).not.toHaveBeenCalled();
    expect(mocks.native).not.toHaveBeenCalled();
  });
  // 【補足】0.x 系の古いネイティブ版も、ローカルに存在すればロールバック先として許可されること。
  it('allows rollback to a 0.x native version if the service finds it', async () => {
    const target = '0.26.9';
    mocks.rollback.mockResolvedValueOnce({ version: target, reused: true });
    await expect(createQwenInstallation().rollback(target)).resolves.toEqual({
      version: target,
      reused: true,
    });
    expect(mocks.native.mock.calls[0][0].policy.allows(target, 'rollback')).toBe(
      true,
    );
  });
  // 【補足】更新は SemVer の優先順位で「より新しい」場合だけ行うこと。ビルドメタデータ（+old /
  // +different）は優先順位に影響しないので同じ版とみなして更新しない。プレリリースの番号は
  // 数値比較なので beta.10 は beta.9 より新しく、更新が行われる。
  it('only updates to a higher version by SemVer precedence', async () => {
    mocks.running = '1.0.0-beta.9+old';
    const installation = createQwenInstallation();
    await expect(
      installation.update({ version: '1.0.0-beta.9+different' }),
    ).resolves.toEqual({ version: mocks.running, changed: false });
    await expect(
      installation.update({ version: '1.0.0-beta.10' }),
    ).resolves.toEqual({ version: '1.0.0-beta.10', changed: true });
    expect(mocks.update).toHaveBeenCalledOnce();
  });
  // 【補足】install では、インストール元マーカー 'curl-bash' と、「実行中の自分自身
  // （process.execPath）を版 1.0.0 として配置に使う」bootstrap 関数を共通サービスに渡すこと。
  // bootstrap は関数として渡され、必要になったときだけ評価される（遅延評価）。
  // skipPath でも PATH 設定以外は通常どおり行い、最後に cleanup(版) を呼ぶこと。
  it('passes a lazy verified bootstrap to the common service and skips PATH when requested', async () => {
    await createQwenInstallation().install({
      version: '1.0.1',
      skipPath: true,
    });
    const options = mocks.install.mock.calls[0][0];
    expect(options.sourceMarker).toBe('curl-bash');
    await expect(options.bootstrap()).resolves.toEqual({
      version: '1.0.0',
      binaryPath: process.execPath,
    });
    expect(mocks.cleanup).toHaveBeenCalledWith('1.0.1');
  });
  // 【補足】ユーザーが明示的に `qwen update` を実行して成功したら、ロールバック後の一時停止を解除する
  // （pause ファイルを削除する）こと。一時停止は自動更新だけを止めるもので、手動更新は妨げない。
  it('clears a rollback pause after an explicit successful update', async () => {
    await writeFile(
      join(mocks.directory, 'pause'),
      new Date(Date.now() + 3600000).toISOString(),
    );
    const installation = createQwenInstallation();
    expect(await installation.isPaused()).toBe(true);
    await expect(installation.update()).resolves.toEqual({
      version: '1.0.1',
      changed: true,
    });
    expect(mocks.update).toHaveBeenCalledOnce();
    await expect(
      readFile(join(mocks.directory, 'pause')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  // 【補足】自動更新（automatic: true）は、ロック待ちの間に別プロセスがロールバックして一時停止を
  // 書いた可能性があるため、ロック取得後に一時停止を再確認し、停止中なら何もせず終わること。
  // acquire のモック内で pause ファイルを書くことで、その競合を再現している。
  it('rechecks rollback pause after obtaining the installation lock', async () => {
    mocks.acquire.mockImplementationOnce(async () => {
      await writeFile(
        join(mocks.directory, 'pause'),
        new Date(Date.now() + 3600000).toISOString(),
      );
      return 'lock';
    });
    await expect(
      createQwenInstallation().update({ version: '1.0.1', automatic: true }),
    ).resolves.toEqual({ version: '1.0.0', changed: false });
    expect(mocks.native).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith('lock');
  });
});

// 【補足】process.platform を 'win32' に偽装した Windows 固有の検証。
// Windows では qwen.exe がコピーで配置されるため、ファイル名から版が分からず、
// 実際に `qwen.exe --version` を実行（probe）して現在の版を調べる。
describe('Qwen Windows product orchestration', () => {
  beforeEach(() =>
    Object.defineProperty(process, 'platform', { value: 'win32' }),
  );
  // 【補足】版ディレクトリに qwen.exe を作り、probe（--version の実行結果）が指定の版を返すようにする。
  async function entry(version: string) {
    const binary = join(mocks.directory, 'versions/qwen.exe');
    await writeFile(binary, 'fixture');
    mocks.probe.mockResolvedValue({ stdout: version + '\n', stderr: '' });
    return binary;
  }
  // 【補足】Windows の install は、起動用エントリーを versions/qwen.exe として共通サービスを使い、
  // PATH 設定はレジストリ方式（configurePATHWindows）だけを呼ぶこと。Unix 用のシェル設定は呼ばない。
  it('installs through the public service and configures only the Windows user PATH', async () => {
    await createQwenInstallation().install({ version: '1.0.1' });
    expect(mocks.native.mock.calls[0][0].paths.linkPath).toBe(
      join(mocks.directory, 'versions/qwen.exe'),
    );
    expect(mocks.install.mock.calls[0][0].sourceMarker).toBe('curl-bash');
    expect(mocks.windowsPath).toHaveBeenCalledWith(
      join(mocks.directory, 'versions'),
      undefined,
    );
    expect(mocks.unixPath).not.toHaveBeenCalled();
  });
  // 【補足】install の skipPath では PATH を設定しないこと。その後の `qwen configure-path`（手動修復）は
  // rebroadcast: true でレジストリ設定を行い、登録済みでも変更通知を送り直すこと。
  it('honors skip-path and configures the registry for manual repair', async () => {
    const installation = createQwenInstallation();
    await installation.install({ skipPath: true });
    expect(mocks.windowsPath).not.toHaveBeenCalled();
    await expect(installation.configurePath()).resolves.toMatchObject({
      method: 'registry',
    });
    expect(mocks.windowsPath).toHaveBeenCalledOnce();
    expect(mocks.windowsPath).toHaveBeenCalledWith(
      join(mocks.directory, 'versions'),
      { rebroadcast: true },
    );
  });
  // 【補足】コピー配置の qwen.exe が 1.0.2（実行中の 1.0.0 より新しい）なら更新しないこと。
  // probe が realpath 済みのパスに対して `--version`、10 秒タイムアウト、ウィンドウ非表示で
  // 呼ばれることも確認する。
  it('does not overwrite a newer copied entry from an older running process', async () => {
    const binary = await entry('1.0.2');
    await expect(createQwenInstallation().update()).resolves.toEqual({
      version: '1.0.2',
      changed: false,
    });
    expect(mocks.native).not.toHaveBeenCalled();
    expect(mocks.probe).toHaveBeenCalledWith(
      await realpath(binary),
      ['--version'],
      expect.objectContaining({ timeout: 10000, windowsHide: true }),
    );
  });
  // 【補足】コピー配置の qwen.exe が 1.0.0 なら、共通サービスで 1.0.1 へ更新すること。
  it('updates a copied entry through the common service', async () => {
    await entry('1.0.0');
    await expect(createQwenInstallation().update()).resolves.toEqual({
      version: '1.0.1',
      changed: true,
    });
    expect(mocks.update).toHaveBeenCalledOnce();
  });
  // 【補足】ロールバックが「より古い版か」の比較は、実行中の版ではなく有効なエントリー（1.0.3）の版と
  // 行うこと。1.0.2 へのロールバックが成功し、一時停止状態になること。
  it('compares rollback with the activated entry and preserves the pause', async () => {
    await entry('1.0.3');
    mocks.rollback.mockResolvedValueOnce({ version: '1.0.2', reused: true });
    const installation = createQwenInstallation();
    await expect(installation.rollback('1.0.2')).resolves.toMatchObject({
      version: '1.0.2',
    });
    expect(await installation.isPaused()).toBe(true);
    expect(mocks.rollback).toHaveBeenCalledOnce();
  });
  // 【補足】実行中は 1.0.3 だが、別プロセスが既に 1.0.1 へロールバック済みの場合、1.0.2 への
  // 「ロールバック」は実際にはアップグレードになるので拒否すること。
  it('does not turn rollback into an upgrade after another process has rolled back', async () => {
    mocks.running = '1.0.3';
    await entry('1.0.1');
    await expect(createQwenInstallation().rollback('1.0.2')).rejects.toThrow(
      'older',
    );
    expect(mocks.native).not.toHaveBeenCalled();
  });
  it.each(['../0.26.9', 'garbage'])(
    'rejects an invalid activated version %s',
    async (version) => {
      // 【補足】--version の出力がパス風の文字列や不正な値なら、版として信用せずエラーにし、
      // ロックは必ず解放すること（出力をそのままファイル名に使う等の危険を避ける）。
      await entry(version);
      await expect(createQwenInstallation().update()).rejects.toThrow();
      expect(mocks.native).not.toHaveBeenCalled();
      expect(mocks.release).toHaveBeenCalledWith('lock');
    },
  );
  // 【補足】qwen.exe --version の実行が失敗（タイムアウト等）したら、推測で進めず変更を中止し、
  // ロックを解放すること。
  it('aborts changes and releases the lock if the activated program cannot be queried', async () => {
    await entry('1.0.0');
    mocks.probe.mockRejectedValueOnce(new Error('probe timed out'));
    await expect(createQwenInstallation().update()).rejects.toThrow(
      'probe timed out',
    );
    expect(mocks.native).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith('lock');
  });
  // 【補足】Windows で qwen.exe の realpath が権限エラーになった場合、実行中の版で代用せずエラーにすること
  // （代用すると、新しい版を古い版で上書きしてしまう恐れがある）。probe も実行しない。
  it('does not fall back to the running version when the Windows entry is unreadable', async () => {
    await entry('1.0.2');
    mocks.pathDenied = true;
    await expect(createQwenInstallation().update()).rejects.toThrow(
      'entry access denied',
    );
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(mocks.native).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith('lock');
  });
  // 【補足】qwen.exe が管理ディレクトリ外のファイルへのリンクになっている場合、版を調べるために
  // それを実行することは避け（任意プログラム実行の防止）、'outside' エラーにすること。
  it('does not execute an entry redirected outside the managed directory', async () => {
    const foreign = join(mocks.directory, 'foreign.exe');
    await writeFile(foreign, 'fixture');
    await symlink(foreign, join(mocks.directory, 'versions/qwen.exe'));
    await expect(createQwenInstallation().update()).rejects.toThrow('outside');
    expect(mocks.probe).not.toHaveBeenCalled();
  });
});

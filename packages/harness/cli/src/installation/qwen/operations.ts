/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { getVersion, isStandaloneBinary } from '@qwen-code/core';
import { readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compare as compareVersions } from 'semver';
import { createNativeInstallation } from '../nativeInstallationService.js';
import type { NativeEvent } from '../nativeInstallationService.js';
import { configurePATHUnix } from '../install/pathConfig.js';
import { configurePATHWindows } from '../install/pathConfigWindows.js';
import { createInstallationSource, PackageManager } from '../source.js';
import { createUpdateLock } from '../update/updateLock.js';
import {
  AUTO_UPDATE_PAUSE_DURATION_MS,
  MAX_KEPT_VERSIONS,
} from '../update/updateTypes.js';
import {
  createQwenReleasePolicy,
  latestQwenRelease,
  qwenVersion,
} from './releasePolicy.js';
import { getQwenPaths, getQwenReleaseBaseURL } from './paths.js';

// 【補足】このファイルの役割: Qwen 製品としてのインストール操作（install / check / update /
// rollback / isPaused / configurePath）をまとめた窓口を作る。
// - 呼び出し元: qwen/commands.ts（各サブコマンド）と installation/plugin.ts（起動時の自動更新）。
// - ネイティブ処理は nativeInstallationService.ts、バージョン選択は qwen/releasePolicy.ts、
//   配置先は qwen/paths.ts、PATH 設定は install/pathConfig*.ts、排他ロックは update/updateLock.ts。
// - ここで担当するのは製品固有の判断: 対応 OS の確認、ネイティブ版として導入されているかの確認
//   （npm/Homebrew 版を書き換えない）、現在の版の特定、ロールバック後 24 時間の自動更新停止など。

// 【補足】ファクトリー関数。内部関数が paths / lock / source を共有し、最後に公開する
// 操作だけをオブジェクトとして返す（Java なら private フィールドを持つクラスに相当）。
export function createQwenInstallation() {
  const paths = getQwenPaths();
  const lock = createUpdateLock(paths.lockFile, ['qwen']);
  const source = createInstallationSource({
    cliBin: 'qwen',
    npmPackages: ['@qwen-code/qwen-code'],
    homebrewToken: 'qwen-code',
  });
  const assertPlatform = () => {
    if (!['darwin', 'linux', 'win32'].includes(process.platform))
      throw new Error(
        'Qwen native installation supports macOS, Linux and Windows.',
      );
  };
  // 【補足】~/.qwen/update.lock のファイルロックを取って operation を実行し、成功・失敗に
  // かかわらず finally で解放する。複数の qwen プロセスが同時に更新して壊れるのを防ぐ。
  async function withLock<T>(operation: () => Promise<T>): Promise<T> {
    assertPlatform();
    const handle = await lock.acquireLock();
    try {
      return await operation();
    } finally {
      await lock.releaseLock(handle);
    }
  }
  // 【補足】ネイティブ版（PackageManager.BINARY かつ単体実行ファイルとして動作中）でなければ
  // 例外にする。npm や Homebrew で入れた版をネイティブ更新で上書きしないための確認。
  async function assertManaged() {
    const info = await source.getInstallationInfo(process.cwd(), false);
    if (info.packageManager !== PackageManager.BINARY || !isStandaloneBinary())
      throw new Error(
        `Native updates require a native installation (detected: ${info.packageManager}). Use the original package manager, or reinstall with the Qwen native installer.`,
      );
  }
  // 【補足】操作ごとに、指定バージョン・force・進捗コールバックを反映した
  // NativeInstallationService を新しく作る。
  function service(
    version?: string,
    force = false,
    events?: (event: NativeEvent) => void,
  ) {
    return createNativeInstallation({
      paths,
      keepVersions: MAX_KEPT_VERSIONS,
      events,
      policy: createQwenReleasePolicy({
        baseURL: getQwenReleaseBaseURL(),
        version,
        force,
      }),
    });
  }
  // 【補足】「現在の版」を決める。
  // - Windows でエントリー（qwen.exe）が存在する: `--version` 付きで実際に起動して版を読む。
  // - それ以外: エントリーのリンク先ファイル名（qwen-<版>）から版を取り出し、実行中の版より
  //   新しければそれを採用する（別プロセスが既に更新済みの場合）。そうでなければ実行中の版。
  async function currentVersion() {
    const running = await getVersion();
    const entry = await realpath(paths.linkPath).catch(
      (error: NodeJS.ErrnoException) => {
        if (process.platform === 'win32' && error.code !== 'ENOENT')
          throw error;
        return '';
      },
    );
    const versionDir = await realpath(paths.binDir).catch(() => paths.binDir);
    if (process.platform === 'win32' && entry) {
      // Windows may activate by copying qwen.exe, so realpath cannot identify
      // its version. Read the managed entry instead of trusting version.txt,
      // which is not updated by offline rollback. A failed probe aborts changes.
      // Windows では qwen.exe をコピーして有効化する場合があり、realpath
      // だけではバージョンが分からない。オフラインのロールバックで更新されない version.txt に
      // 頼らず、管理対象の起動用エントリーを読む。確認に失敗した場合は変更を中止する。
      if (dirname(entry).toLowerCase() !== versionDir.toLowerCase())
        throw new Error(
          'The Qwen entry is outside its managed version directory.',
        );
      const { stdout } = await promisify(execFile)(entry, ['--version'], {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      });
      return qwenVersion(stdout.trim());
    }
    const active = basename(entry)
      .replace(/^qwen-/, '')
      .replace(/\.exe$/, '');
    // An older running session must not undo an update by another invocation.
    // 古いバージョンで動作中のセッションが、別の呼び出しによる更新を元に戻さないようにする。
    if (dirname(entry) === versionDir) {
      try {
        qwenVersion(active);
        if (compareVersions(active, running) > 0) return active;
      } catch {
        // Only the known versioned layout contributes an active version.
        // 使用中のバージョンを特定するのは、既知のバージョン別配置の場合だけ。
      }
    }
    return running;
  }
  const configureEntryPath = (options?: { rebroadcast: boolean }) =>
    process.platform === 'win32'
      ? configurePATHWindows(dirname(paths.linkPath), options)
      : configurePATHUnix(dirname(paths.linkPath));
  // 【補足】更新の有無だけを調べる（ロックは取らない）。plugin.ts の自動更新確認と
  // `qwen update --check` から呼ばれる。
  async function check() {
    assertPlatform();
    await assertManaged();
    const current = await currentVersion();
    const manifest = await latestQwenRelease(getQwenReleaseBaseURL());
    return {
      current,
      latest: manifest.latest,
      available: compareVersions(manifest.latest, current) > 0,
    };
  }
  // 【補足】`qwen install` の本体。ネイティブ版のインストール後に PATH を設定する。
  // PATH 設定に失敗した場合は、インストール自体は済んでいる旨を含むエラーにする。
  // 既存の版を再利用した場合（reused）は古い版の後片付けを省く。
  async function install(options: {
    version?: string;
    force?: boolean;
    skipPath?: boolean;
  }) {
    return withLock(async () => {
      // Do not overwrite an entry owned by a package manager.
      // パッケージマネージャーが所有する起動用エントリーは上書きしない。
      const existing = await realpath(paths.linkPath).catch(() => '');
      if (/[/\\](?:node_modules|Cellar|Caskroom)[/\\]/.test(existing))
        throw new Error(
          'The qwen entry is managed by a package manager. Remove that installation before using curl.',
        );
      const native = service(options.version, options.force);
      const result = await native.install({
        sourceMarker: 'curl-bash',
        bootstrap: async () =>
          isStandaloneBinary()
            ? { version: await getVersion(), binaryPath: process.execPath }
            : undefined,
      });
      const pathResult = options.skipPath
        ? undefined
        : await configureEntryPath();
      if (pathResult?.errorMessage)
        throw new Error(
          `Qwen is installed at ${paths.linkPath}, but PATH configuration failed: ${pathResult.errorMessage}`,
        );
      if (!result.reused) await native.cleanup(result.version);
      return { ...result, pathResult };
    });
  }
  // 【補足】更新の本体。対象版（指定がなければマニフェストの最新版）が現在の版より
  // 新しくなければ何もしない（changed: false）。更新に成功したら自動更新の一時停止を解除する。
  // options は manualUpdateProgress.ts の戻り値（手動）または { version, automatic: true }（自動）。
  async function update(
    options: {
      version?: string;
      automatic?: boolean;
      onUpdateAvailable?: (current: string, target: string) => void;
      onNativeEvent?: (event: NativeEvent) => void;
    } = {},
  ) {
    return withLock(async () => {
      await assertManaged();
      const current = await currentVersion();
      // Recheck after acquiring the lock: rollback may have completed while
      // this background update was waiting. Manual updates remain explicit.
      // ロック取得後に再確認する。バックグラウンド更新が待機している間に
      // ロールバックが終わっている可能性がある。手動更新は明示的な要求として扱う。
      if (options.automatic && (await isPaused()))
        return { version: current, changed: false };
      const version = options.version
        ? qwenVersion(options.version)
        : (await latestQwenRelease(getQwenReleaseBaseURL())).latest;
      if (compareVersions(version, current) <= 0)
        return { version: current, changed: false };
      options.onUpdateAvailable?.(current, version);
      await service(version, false, options.onNativeEvent).update();
      await rm(paths.pauseFile, { force: true });
      return { version, changed: true };
    });
  }
  // 【補足】ロールバックの本体。--to 指定時は現在より古い版であることを確認する。
  // 成功したら pauseFile に「現在時刻 + 24 時間」を書き、その間は自動更新で元に戻らないようにする。
  async function rollback(version?: string) {
    return withLock(async () => {
      await assertManaged();
      if (version !== undefined) {
        const current =
          process.platform === 'win32'
            ? await currentVersion()
            : await getVersion();
        if (compareVersions(qwenVersion(version), current) >= 0)
          throw new Error(
            'Rollback target must be older than the active Qwen version.',
          );
      }
      const result = await service(version).rollback(
        version === undefined ? { previous: true } : undefined,
      );
      await writeFile(
        paths.pauseFile,
        new Date(Date.now() + AUTO_UPDATE_PAUSE_DURATION_MS).toISOString() +
          '\n',
        { mode: 0o600 },
      );
      return result;
    });
  }
  // 【補足】pauseFile の日時が未来なら一時停止中。ファイルが無い・不正な日時なら
  // Date.parse が NaN を返し、比較は false になる。
  async function isPaused() {
    const value = await readFile(paths.pauseFile, 'utf8').catch(() => '');
    return Date.parse(value.trim()) > Date.now();
  }
  async function configurePath() {
    assertPlatform();
    const result = await configureEntryPath({ rebroadcast: true });
    if (result.errorMessage) throw new Error(result.errorMessage);
    return result;
  }
  return { install, check, update, rollback, isPaused, configurePath };
}

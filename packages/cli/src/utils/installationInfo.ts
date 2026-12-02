/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger, isGitRepository } from '@qwen-code/qwen-code-core';
import type { JsRuntime } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { getNpmNodePath } from './npm-runtime.js';

export enum PackageManager {
  NPM = 'npm',
  YARN = 'yarn',
  PNPM = 'pnpm',
  PNPX = 'pnpx',
  BUN = 'bun',
  BUNX = 'bunx',
  HOMEBREW = 'homebrew',
  STANDALONE = 'standalone',
  NPX = 'npx',
  UNKNOWN = 'unknown',
}

export function getNpmCliPath(
  nodePath = getNpmNodePath(),
  platform = process.platform,
): string {
  if (platform === 'win32') {
    return path.win32.join(
      path.win32.dirname(nodePath),
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    );
  }
  // Prefer the npm symlink that sits next to the node binary and resolve it to
  // the real npm-cli.js. On split layouts where npm is not adjacent to node,
  // fall back to the conventional `<prefix>/lib/node_modules/npm` location
  // instead of throwing synchronously — getNpmCliPath is called from a
  // non-async site (handleAutoUpdate), and a returned best-effort path lets the
  // downstream spawn surface any failure through its 'error' handler.
  //
  // Node version managers (mise, asdf, proto) may replace bin/npm with a shell
  // wrapper instead of a symlink to npm-cli.js. Validate the resolved path is a
  // .js file before returning it; otherwise use the conventional fallback.
  //
  // This branch is POSIX-only; pin path.posix (not the host-default path) so the
  // separator stays correct even when a caller passes an explicit `platform`
  // that differs from the host, e.g. getNpmCliPath('/usr/bin/node', 'linux') on
  // a Windows host.
  //
  // 日本語
  // Node.js のバイナリーと同じディレクトリにある npm のシンボリックリンクを優先し、
  // 実体の npm-cli.js を解決する。npm が Node.js と別のディレクトリにある構成では、
  // 通常の `<prefix>/lib/node_modules/npm` に切り替える。
  // getNpmCliPath の呼び出し元（handleAutoUpdate）は同期処理なので、ここでは例外を投げず、
  // 分かる範囲のパスを返す。後続の spawn が失敗した場合は、
  // その 'error' ハンドラーで通知できる。
  //
  // Node.js のバージョン管理ツール（mise、asdf、proto）は、bin/npm を
  // シンボリックリンクからシェルラッパーに置き換える場合がある。
  // 解決したパスは .js ファイルの場合だけ返し、それ以外は従来の代替パスを使う。
  //
  // POSIX 専用の分岐なので、ホストの既定の path ではなく path.posix を使う。
  // 呼び出し元がホストと異なる `platform` を明示しても、区切り文字を正しく扱うため。
  // たとえば Windows 上で getNpmCliPath('/usr/bin/node', 'linux') を呼ぶ場合。
  // この場合も POSIX の区切り文字を使う。
  const npmCliJs = path.posix.join(
    path.posix.dirname(nodePath),
    '..',
    'lib',
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  const adjacentNpm = path.posix.join(path.posix.dirname(nodePath), 'npm');
  try {
    const resolved = fs.realpathSync(adjacentNpm);
    if (resolved.endsWith('.js')) return resolved;
    return npmCliJs;
  } catch {
    return npmCliJs;
  }
}

const debugLogger = createDebugLogger('INSTALLATION_INFO');
const STANDALONE_UNIX_INSTALLER =
  'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh';
const STANDALONE_WINDOWS_INSTALLER =
  'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1';
// Both the detector message and the formatter's split read this one constant.
// The sentence must stay byte-identical to the i18n catalogue key in
// locales/*.js; the trailing space separates the interpolated command and is
// trimmed from the line handed to t().
//
// 日本語
// 環境検出時のメッセージとフォーマッターでの分割の両方がこの定数を参照する。
// この文は locales/*.js の i18n カタログのキーと
// バイト単位で一致させる。末尾の空白は埋め込むコマンドとの間を区切るためのもので、
// t() に行を渡す前に取り除く。
const STANDALONE_UPDATE_PREFIX =
  'Standalone install detected. Please rerun the standalone installer to update: ';

function getStandaloneInstallerUrl(): string {
  return process.platform === 'win32'
    ? STANDALONE_WINDOWS_INSTALLER
    : STANDALONE_UNIX_INSTALLER;
}

export function resolveUpdateCommand(
  updateCommand: string,
  latestVersion: string,
): string {
  const isNightly = latestVersion.includes('nightly');
  return updateCommand.replace(
    '@latest',
    isNightly ? '@nightly' : `@${latestVersion}`,
  );
}

export function formatUpdateInstructions(
  installationInfo: InstallationInfo,
  latestVersion: string,
): string[] {
  const lines: string[] = [];

  if (installationInfo.updateMessage && !installationInfo.updateCommand) {
    lines.push(
      ...formatUpdateMessage(installationInfo.updateMessage, latestVersion),
    );
  }

  if (installationInfo.updateCommand) {
    const updateCmd = resolveUpdateCommand(
      installationInfo.updateCommand,
      latestVersion,
    );
    lines.push('Run the following to update:', `  ${updateCmd}`);
  } else if (!installationInfo.updateMessage) {
    lines.push('Manual update required. Please reinstall Qwen Code.');
  }

  return lines;
}

function formatUpdateMessage(
  updateMessage: string,
  latestVersion: string,
): string[] {
  const message = resolveUpdateCommand(updateMessage, latestVersion);

  const sudoPrefix = 'Update requires sudo. Please run: ';
  if (message.startsWith(sudoPrefix)) {
    return [
      'Update requires sudo. Please run:',
      `  ${message.slice(sudoPrefix.length)}`,
    ];
  }

  if (message.startsWith(STANDALONE_UPDATE_PREFIX)) {
    return [
      STANDALONE_UPDATE_PREFIX.trimEnd(),
      ` ${message.slice(STANDALONE_UPDATE_PREFIX.length)}`,
    ];
  }

  return [message];
}

export interface InstallationInfo {
  packageManager: PackageManager;
  isGlobal: boolean;
  isStandalone?: boolean;
  standaloneDir?: string;
  updateCommand?: string;
  updateMessage?: string;
}

const execFileAsync = promisify(childProcess.execFile);

// Slow hosts must not hang startup on this lookup.
//
// 日本語
// ホストの応答が遅くても、この検索で起動が止まらないようにする。
const HOMEBREW_INFO_TIMEOUT_MS = 5000;

/**
 * Best-effort lookup of the newest formula version visible in local Homebrew
 * metadata. While the homebrew-core formula lags the npm `latest` tag,
 * `brew upgrade` is a no-op, and an npm-based "update available"
 * notification would repeat on every startup with no way to clear it
 * (#9493). Callers use this to decide whether a Homebrew install can
 * actually be updated before notifying.
 *
 * Returns null when the version cannot be determined (brew missing,
 * timeout, unexpected output); callers keep the legacy notify behavior in
 * that case rather than silently hiding a real update.
 *
 * 日本語
 * ローカルの Homebrew メタデータで確認できる最新のフォーミュラのバージョンを、可能な範囲で調べる。
 * homebrew-core のフォーミュラが npm の `latest` タグより古い間は、`brew upgrade` を実行しても
 * 更新されない。npm の情報だけで更新を案内すると、消せない通知が起動のたびに出てしまう（#9493）。
 * 呼び出し元は通知を出す前に、Homebrew 版を実際に更新できるかをこれで確認する。
 * brew がない、時間切れ、出力が想定外など、バージョンが分からない場合は null を返す。
 * 本当にある更新を通知から外さないよう、その場合は従来どおり通知する。
 */
export async function getHomebrewLatestVersion(
  formula = 'qwen-code',
  run: typeof execFileAsync = execFileAsync,
): Promise<string | null> {
  try {
    const { stdout } = await run(
      'brew',
      ['info', '--json=v2', '--formula', formula],
      { encoding: 'utf8', timeout: HOMEBREW_INFO_TIMEOUT_MS },
    );
    const parsed = JSON.parse(String(stdout)) as {
      formulae?: Array<{ versions?: { stable?: unknown } }>;
    };
    const stable = parsed.formulae?.[0]?.versions?.stable;
    return typeof stable === 'string' && stable.length > 0 ? stable : null;
  } catch (error) {
    debugLogger.warn('Failed to query Homebrew formula version:', error);
    return null;
  }
}

export function getInstallationInfo(
  projectRoot: string,
  isAutoUpdateEnabled: boolean,
): InstallationInfo {
  const cliPath = process.argv[1];
  if (!cliPath) {
    return { packageManager: PackageManager.UNKNOWN, isGlobal: false };
  }

  try {
    // Normalize path separators to forward slashes for consistent matching.
    //
    // 日本語
    // 比較をそろえるため、パスの区切りをスラッシュに正規化する。
    const realPath = fs.realpathSync(cliPath).replace(/\\/g, '/');
    const normalizedProjectRoot = projectRoot?.replace(/\\/g, '/');
    const isGit = isGitRepository(process.cwd());

    // Check for local git clone first
    //
    // 日本語
    // 最初にローカルの Git クローンかどうかを確認する。
    if (
      isGit &&
      normalizedProjectRoot &&
      isSamePathOrInside(realPath, normalizedProjectRoot) &&
      !realPath.includes('/node_modules/')
    ) {
      return {
        packageManager: PackageManager.UNKNOWN, // Not managed by a package manager in this sense（この判定ではパッケージマネージャーで管理されていないと扱う。）
        isGlobal: false,
        updateMessage:
          'Running from a local git clone. Please update with "git pull".',
      };
    }

    // Check for npx/pnpx
    //
    // 日本語
    // npx または pnpm 経由か確認する。
    if (realPath.includes('/.npm/_npx') || realPath.includes('/npm/_npx')) {
      return {
        packageManager: PackageManager.NPX,
        isGlobal: false,
        updateMessage: 'Running via npx, update not applicable.',
      };
    }
    if (realPath.includes('/.pnpm/_pnpx')) {
      return {
        packageManager: PackageManager.PNPX,
        isGlobal: false,
        updateMessage: 'Running via pnpx, update not applicable.',
      };
    }

    const standaloneInfo = getStandaloneInstallInfo(
      realPath,
      isAutoUpdateEnabled,
    );
    if (standaloneInfo) {
      return standaloneInfo;
    }

    // Check for Homebrew
    //
    // 日本語
    // Homebrew でインストールされたか確認する。
    if (process.platform === 'darwin') {
      try {
        // We do not support homebrew for now, keep forward compatibility for future use
        //
        // 日本語
        // 現時点では Homebrew に対応していないが、将来の対応に備えて互換性を維持する。
        childProcess.execSync('brew list -1 | grep -q "^qwen-code$"', {
          stdio: 'ignore',
        });
        return {
          packageManager: PackageManager.HOMEBREW,
          isGlobal: true,
          updateMessage:
            'Installed via Homebrew. Please update with "brew upgrade".',
        };
      } catch (_error) {
        // continue to the next check
        //
        // 日本語
        // 次のチェックへ進む。
      }
    }

    // Check for pnpm
    //
    // 日本語
    // pnpm でインストールされたか確認する。
    if (realPath.includes('/.pnpm/global')) {
      const updateCommand = 'pnpm add -g @qwen-code/qwen-code@latest';
      return {
        packageManager: PackageManager.PNPM,
        isGlobal: true,
        updateCommand,
        updateMessage: isAutoUpdateEnabled
          ? 'Installed with pnpm. Attempting to automatically update now...'
          : `Please run ${updateCommand} to update`,
      };
    }

    // Check for yarn
    //
    // 日本語
    // Yarn でインストールされたか確認する。
    if (realPath.includes('/.yarn/global')) {
      const updateCommand = 'yarn global add @qwen-code/qwen-code@latest';
      return {
        packageManager: PackageManager.YARN,
        isGlobal: true,
        updateCommand,
        updateMessage: isAutoUpdateEnabled
          ? 'Installed with yarn. Attempting to automatically update now...'
          : `Please run ${updateCommand} to update`,
      };
    }

    // Check for bun
    //
    // 日本語
    // Bun でインストールされたか確認する。
    if (realPath.includes('/.bun/install/cache')) {
      return {
        packageManager: PackageManager.BUNX,
        isGlobal: false,
        updateMessage: 'Running via bunx, update not applicable.',
      };
    }
    if (realPath.includes('/.bun/bin')) {
      const updateCommand = 'bun add -g @qwen-code/qwen-code@latest';
      return {
        packageManager: PackageManager.BUN,
        isGlobal: true,
        updateCommand,
        updateMessage: isAutoUpdateEnabled
          ? 'Installed with bun. Attempting to automatically update now...'
          : `Please run ${updateCommand} to update`,
      };
    }

    // Check for local install
    //
    // 日本語
    // ローカルにインストールされたか確認する。
    if (
      normalizedProjectRoot &&
      isSamePathOrInside(realPath, `${normalizedProjectRoot}/node_modules`)
    ) {
      let pm = PackageManager.NPM;
      if (fs.existsSync(path.join(projectRoot, 'yarn.lock'))) {
        pm = PackageManager.YARN;
      } else if (fs.existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) {
        pm = PackageManager.PNPM;
      } else if (fs.existsSync(path.join(projectRoot, 'bun.lockb'))) {
        pm = PackageManager.BUN;
      }
      return {
        packageManager: pm,
        isGlobal: false,
        updateMessage:
          "Locally installed. Please update via your project's package.json.",
      };
    }

    // Check if the npm global package directory is writable to determine
    // whether `npm install -g` would require sudo.
    //
    // 日本語
    // npm のグローバルパッケージディレクトリに書き込めるか調べ、
    // `npm install -g` に sudo が必要か判断する。
    const npmPackageDir = path.dirname(path.dirname(realPath));
    let npmPrefixWritable = false;
    try {
      fs.accessSync(npmPackageDir, fs.constants.W_OK);
      npmPrefixWritable = true;
    } catch {
      // Not writable (e.g., /usr/local/lib/node_modules owned by root)
      //
      // 日本語
      // 書き込み不可。たとえば /usr/local/lib/node_modules を root が所有する場合。
    }

    if (!npmPrefixWritable) {
      // The npm global prefix requires sudo. Do NOT silently migrate to the
      // standalone installer here: that swaps in a bundled Node runtime which
      // can be incompatible with the host (e.g. an older glibc), breaking users
      // who were updating fine via npm. Keep npm installs on npm and ask the
      // user to update with sudo instead. No updateCommand is returned so the
      // auto-updater does not attempt an unattended sudo.
      //
      // 日本語
      // npm のグローバルプレフィックスを変更するには sudo が必要。
      // ここで通知なしにスタンドアロンインストーラーへ移行しない。移行すると同梱の Node.js ランタイムに
      // 切り替わり、古い glibc などホスト環境と互換性がない場合がある。
      // npm で正常に更新できていた利用者に影響するため、npm でインストールした場合は
      // npm を使い続け、sudo で更新するよう案内する。updateCommand を返さないので、
      // 自動アップデーターが無人で sudo を試みることはない。
      return {
        packageManager: PackageManager.NPM,
        isGlobal: true,
        updateMessage:
          'Update requires sudo. Please run: sudo npm install -g @qwen-code/qwen-code@latest',
      };
    }

    const updateCommand = 'npm install -g @qwen-code/qwen-code@latest';
    return {
      packageManager: PackageManager.NPM,
      isGlobal: true,
      updateCommand,
      updateMessage: isAutoUpdateEnabled
        ? 'Installed with npm. Attempting to automatically update now...'
        : `Please run ${updateCommand} to update`,
    };
  } catch (error) {
    debugLogger.error('Failed to detect installation info:', error);
    return { packageManager: PackageManager.UNKNOWN, isGlobal: false };
  }
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '') || '/';
}

function isSamePathOrInside(candidate: string, parent: string): boolean {
  const normalizedCandidate = stripTrailingSlashes(candidate);
  const normalizedParent = stripTrailingSlashes(parent);
  if (normalizedParent === '/') {
    return normalizedCandidate === '/' || normalizedCandidate.startsWith('/');
  }
  return (
    normalizedCandidate === normalizedParent ||
    normalizedCandidate.startsWith(`${normalizedParent}/`)
  );
}

function getStandaloneInstallInfo(
  realPath: string,
  isAutoUpdateEnabled: boolean,
): InstallationInfo | null {
  const installDir = standaloneInstallDirForCliPath(realPath);
  if (!installDir || !isStandaloneInstallDir(installDir)) {
    return null;
  }

  const installerUrl = getStandaloneInstallerUrl();
  const updateCommand =
    process.platform === 'win32'
      ? `powershell -ExecutionPolicy Bypass -c "irm ${installerUrl} | iex"`
      : `curl -fsSL ${installerUrl} | bash`;

  return {
    packageManager: PackageManager.STANDALONE,
    isGlobal: true,
    isStandalone: true,
    standaloneDir: installDir,
    updateMessage: isAutoUpdateEnabled
      ? 'Standalone install detected. Attempting to automatically update now...'
      : `${STANDALONE_UPDATE_PREFIX}${updateCommand}`,
  };
}

function standaloneInstallDirForCliPath(realPath: string): string | null {
  const normalized = realPath.replace(/\\/g, '/');
  const suffix = '/lib/cli.js';
  if (!normalized.endsWith(suffix)) {
    return null;
  }
  return realPath.slice(0, -suffix.length);
}

function isStandaloneInstallDir(installDir: string): boolean {
  try {
    const manifestPath = path.join(installDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return false;
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      name?: unknown;
      target?: unknown;
      runtime?: unknown;
    };
    // Manifest format is produced by writeManifest in create-standalone-package.js.
    //
    // 日本語
    // マニフェストの形式は create-standalone-package.js の writeManifest が出力する。
    if (
      manifest.name !== '@qwen-code/qwen-code' ||
      typeof manifest.target !== 'string' ||
      !isStandaloneTargetForCurrentPlatform(manifest.target)
    ) {
      return false;
    }

    const runtime: JsRuntime = manifest.runtime === 'bun' ? 'bun' : 'node';
    // Installs from before the v0.18.1 entry-point floor only have the
    // installer's launcher; later archives ship the entry point plus the
    // bundled runtime.
    //
    // 日本語
    // エントリーポイントの導入下限である v0.18.1 より前のインストールには、
    // インストーラーのランチャーしかない。それ以降のアーカイブには、エントリーポイントと
    // 同梱ランタイムが入っている。
    return (
      hasStandaloneLauncherLayout(installDir, manifest.target, runtime) ||
      hasStandaloneArchiveLayout(installDir, manifest.target, runtime)
    );
  } catch (err) {
    debugLogger.error('Standalone detection failed:', installDir, err);
    return false;
  }
}

/**
 * Resolves the launcher, bundled-runtime and entry-point paths of a standalone
 * installation for the given target and runtime flavor. The layout is produced
 * by scripts/create-standalone-package.js (writeShims and the runtime
 * installer); keep this in sync when that layout changes.
 *
 * 日本語
 * 指定された対象とランタイムの種類に対応する、スタンドアロン版のランチャー、
 * 同梱ランタイム、エントリーポイントのパスを解決する。ディレクトリ構成は
 * scripts/create-standalone-package.js の writeShims とランタイムインストーラーが
 * 作るため、その構成を変えるときはここもそろえる。
 */
export function standaloneRuntimePaths(
  installDir: string,
  target: string,
  runtime: JsRuntime,
): { launcher: string; interpreter: string; entryPoint: string } {
  const isWindowsTarget = target.startsWith('win');
  return {
    launcher: isWindowsTarget
      ? path.join(installDir, 'bin', 'qwen.cmd')
      : path.join(installDir, 'bin', 'qwen'),
    interpreter: isWindowsTarget
      ? path.join(installDir, runtime, `${runtime}.exe`)
      : path.join(installDir, runtime, 'bin', runtime),
    entryPoint: path.join(installDir, 'lib', 'cli-entry.js'),
  };
}

function hasStandaloneLauncherLayout(
  installDir: string,
  target: string,
  runtime: JsRuntime,
): boolean {
  const { launcher, interpreter } = standaloneRuntimePaths(
    installDir,
    target,
    runtime,
  );
  return (
    fs.existsSync(launcher) &&
    fs.existsSync(interpreter) &&
    isStandaloneRuntimeFile(launcher) &&
    isStandaloneRuntimeFile(interpreter)
  );
}

/**
 * Checks the archive contract shared by the update gate and installation
 * detection: the CLI entry point plus the bundled runtime. The installer's
 * launcher is optional because the update gate accepts repacked archives that
 * ship only the entry point the launcher would exec.
 *
 * 日本語
 * 更新時の判定とインストール検出で共通するアーカイブの要件を確認する。
 * 必要なのは CLI のエントリーポイントと同梱ランタイム。インストーラーのランチャーは任意。
 * 更新時の判定では、ランチャーが実行するエントリーポイントだけを含む再梱包済みアーカイブも受け付ける。
 */
export function hasStandaloneArchiveLayout(
  installDir: string,
  target: string,
  runtime: JsRuntime,
): boolean {
  const { entryPoint, interpreter } = standaloneRuntimePaths(
    installDir,
    target,
    runtime,
  );
  return (
    fs.existsSync(entryPoint) &&
    fs.existsSync(interpreter) &&
    isStandaloneRuntimeFile(interpreter)
  );
}

function isStandaloneTargetForCurrentPlatform(target: string): boolean {
  switch (process.platform) {
    case 'darwin':
      return /^darwin-(arm64|x64)$/.test(target);
    case 'linux':
      return /^linux-(arm64|x64)$/.test(target);
    case 'win32':
      return /^win-(arm64|x64)$/.test(target);
    default:
      return false;
  }
}

function isStandaloneRuntimeFile(filePath: string): boolean {
  const stats = fs.lstatSync(filePath);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    return false;
  }
  return process.platform === 'win32' || (stats.mode & 0o111) !== 0;
}

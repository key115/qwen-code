/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Chrome 拡張機能と通信する Native Messaging Host を
// ユーザー環境（macOS / Linux）に登録・確認・削除するインストーラー。
// Native Messaging は「拡張機能 → ローカル実行ファイル」を stdio で繋ぐ Chrome の仕組みで、
// 各 Chrome 系ブラウザの NativeMessagingHosts ディレクトリに置いた JSON マニフェストが
// 起動するランチャー（~/.qwen/browser-use/host.sh）と、接続を許す拡張機能 ID を指定する。
// 主な公開関数:
// - installChromeNativeHost / uninstallChromeNativeHost / statusChromeNativeHost:
//   scripts/native-host-setup.ts（npm run native-host:install 等）から呼ばれる。
// - ensureChromeNativeHost: src/runtime.ts で初回利用時に自動登録するために呼ばれる。
// - describeChromeProfiles: 拡張機能インスタンス ID から Chrome プロファイル名を推定する（src/runtime.ts）。
// 安全方針: 自分が書いたものではない（foreign な）ランチャー/マニフェストは上書き・削除しない。
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_IDS,
  CHROME_NATIVE_HOST_NAME,
  CHROME_NATIVE_HOST_REVISION,
} from './bridge/protocol.js';
import type { ChromeProfileDescriber } from './bridge/discovery.js';

// 【補足】LAUNCHER_MARKER はランチャー 2 行目に書く「自分が作ったもの」の目印、
// INSTALLATION_MARKER は 3 行目にインストール情報（JSON）を埋め込むための接頭辞。
// ALLOWED_ORIGINS はマニフェストの allowed_origins（接続を許可する拡張機能の origin 一覧）。
const LAUNCHER_MARKER = '# qwen-browser-use native host';
const INSTALLATION_MARKER = '# installation ';
const MANIFEST_FILE = CHROME_NATIVE_HOST_NAME + '.json';
const ALLOWED_ORIGINS = CHROME_EXTENSION_IDS.map(
  (id) => 'chrome-extension://' + id + '/',
);

/**
 * Native Host registration is implemented for these platforms only. The
 * reason is implementation-shaped, not a Chrome limitation: `resolveOptions`
 * has Chrome profile roots for darwin and linux and writes a POSIX `#!/bin/sh`
 * launcher. Windows does have a profile root and a Native Messaging registry
 * key, so adding `win32` here is only correct together with teaching the
 * installer to register there. The runtime's fast-fail for unregisterable
 * platforms reads this same list, so the two cannot drift apart.
 *
 * 日本語
 * Native Host の登録は以下のプラットフォームでのみ実装されている。理由は実装上の都合であり、
 * Chrome の制約ではない: `resolveOptions` が darwin と linux の Chrome プロファイルのルートを
 * 持ち、POSIX の `#!/bin/sh` ランチャーを書き出すためである。Windows にもプロファイルのルートと
 * Native Messaging のレジストリキーはあるので、ここに `win32` を加えるならインストーラーに
 * そこへの登録方法も教える必要がある。登録できないプラットフォームでランタイムが即座に失敗する
 * 判定（src/runtime.ts）も同じこのリストを読むので、両者がずれることはない。
 */
export const NATIVE_HOST_SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = [
  'darwin',
  'linux',
];

// 【補足】インストール対象の指定。nativeHostPath はビルド済み Host スクリプト（native-host.js）
// の絶対パス。homeDir / nodePath / platform は省略時に実行環境の値を使う（テスト時の差し替え用）。
export interface NativeHostInstallOptions {
  nativeHostPath: string;
  homeDir?: string;
  nodePath?: string;
  platform?: NodeJS.Platform;
}

export interface NativeHostInstallResult {
  launcherPath: string;
  manifestPaths: string[];
  skippedForeignPaths: string[];
}

// 【補足】状態確認の結果。ready はランチャーと 1 つ以上のマニフェストが自分のものであり、
// Host スクリプト・ランチャー・node 実行ファイルがアクセス可能な場合に true。
export interface NativeHostStatus extends NativeHostInstallResult {
  installedPaths: string[];
  protocolVersion: number | null;
  hostRevision: number | null;
  nativeHostPath: string | null;
  ready: boolean;
}

// 【補足】ランチャー 3 行目に JSON で埋め込むインストール情報（プロトコル版・リビジョン・パス）。
interface InstalledHost {
  protocolVersion: number;
  revision: number;
  nativeHostPath: string;
  nodePath: string;
}

// 【補足】Native Host をインストールする。手順:
//   1. Host スクリプトを読み、node が実行可能か確認する
//   2. 既存ランチャーが他者のもの（マーカーなし）なら上書きを拒否する
//   3. Host スクリプトを内容の SHA-256 ハッシュ名のディレクトリ（hosts/<hash>/native-host.mjs）
//      にコピーする。同名で内容が違えば改ざんとみなしエラー
//   4. ランチャー（#!/bin/sh + マーカー + インストール情報 + exec node host）を権限 0700 で書く
//   5. 各ブラウザのマニフェストを書き、最終状態を statusChromeNativeHost() で返す
// ディレクトリは 0700、Host は 0600 とし、他ユーザーから読めない/書けないようにしている。
export async function installChromeNativeHost(
  options: NativeHostInstallOptions,
): Promise<NativeHostStatus> {
  const resolved = resolveOptions(options);
  const hostContents = await readFile(resolved.nativeHostPath, 'utf8');
  await access(resolved.nodePath, constants.X_OK);
  const existingLauncher = await readExistingFile(resolved.launcherPath);
  if (existingLauncher !== null && !isOwnedLauncher(existingLauncher)) {
    throw new Error(
      'Refusing to replace a foreign Native Host launcher: ' +
        resolved.launcherPath,
    );
  }
  await mkdir(dirname(resolved.launcherPath), {
    recursive: true,
    mode: 0o700,
  });
  const installedHostPath = join(
    dirname(resolved.launcherPath),
    'hosts',
    createHash('sha256').update(hostContents).digest('hex'),
    'native-host.mjs',
  );
  await mkdir(dirname(installedHostPath), { recursive: true, mode: 0o700 });
  const existingHost = await readExistingFile(installedHostPath);
  if (existingHost !== null && existingHost !== hostContents) {
    throw new Error(
      'Installed Native Host content has changed: ' + installedHostPath,
    );
  }
  await atomicWrite(installedHostPath, hostContents, 0o600, existingHost);
  const installation: InstalledHost = {
    protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
    revision: CHROME_NATIVE_HOST_REVISION,
    nativeHostPath: installedHostPath,
    nodePath: resolved.nodePath,
  };
  await atomicWrite(
    resolved.launcherPath,
    [
      '#!/bin/sh',
      LAUNCHER_MARKER,
      INSTALLATION_MARKER + JSON.stringify(installation),
      'exec ' +
        shellQuote(resolved.nodePath) +
        ' ' +
        shellQuote(installedHostPath) +
        ' "$@"',
      '',
    ].join('\n'),
    0o700,
    existingLauncher,
  );

  await writeManifests(resolved);
  return await statusChromeNativeHost(options);
}

// 【補足】インストール済み Host のプロトコルが、この Qwen Code より新しい場合のエラー。
// ダウングレードを避けるため、既存 Host は変更せずにユーザーへ Qwen Code の更新を促す。
// `constructor(readonly x: number)` はパラメータプロパティ（引数宣言と同時にフィールド定義）。
export class NativeHostNewerError extends Error {
  constructor(readonly installedProtocolVersion: number) {
    super(
      'The installed Browser Use Native Host speaks protocol ' +
        installedProtocolVersion +
        ', newer than this Qwen Code (protocol ' +
        CHROME_BRIDGE_PROTOCOL_VERSION +
        '). Update Qwen Code; the installed Host was left unchanged.',
    );
    this.name = 'NativeHostNewerError';
  }
}

/**
 * First-use setup. A usable Host of the same protocol and at least this
 * revision is reused rather than repointed at this CLI's copy, so CLIs from
 * different checkouts do not take turns replacing it. Never downgrades.
 *
 * 日本語
 * 初回利用時のセットアップ。同じプロトコルで、かつこのリビジョン以上の使用可能な Host が
 * あれば、この CLI のコピーへ向け直さずにそのまま再利用する。これにより別々のチェックアウトの
 * CLI が交互に Host を置き換え合うことを防ぐ。ダウングレードは決して行わない。
 * 【補足】判定: 既存が新しいプロトコル → NativeHostNewerError / 未準備・プロトコル不一致・
 * リビジョンが古い → 新規インストール（action: 'installed'）/ それ以外 → マニフェストだけ
 * 書き直して再利用（action: 'reused'）。src/runtime.ts から呼ばれる。
 */
export async function ensureChromeNativeHost(
  options: NativeHostInstallOptions,
): Promise<NativeHostStatus & { action: 'installed' | 'reused' }> {
  const status = await statusChromeNativeHost(options);
  if (
    status.protocolVersion !== null &&
    status.protocolVersion > CHROME_BRIDGE_PROTOCOL_VERSION
  )
    throw new NativeHostNewerError(status.protocolVersion);
  if (
    !status.ready ||
    status.protocolVersion !== CHROME_BRIDGE_PROTOCOL_VERSION ||
    (status.hostRevision ?? 0) < CHROME_NATIVE_HOST_REVISION
  ) {
    return { ...(await installChromeNativeHost(options)), action: 'installed' };
  }
  await writeManifests(resolveOptions(options));
  return { ...(await statusChromeNativeHost(options)), action: 'reused' };
}

// 【補足】アンインストール。自分のものと判定できたマニフェスト・ランチャー・hosts ディレクトリ
// だけを削除し、他者のものは skippedForeignPaths に記録して残す。
export async function uninstallChromeNativeHost(
  options: NativeHostInstallOptions,
): Promise<NativeHostInstallResult> {
  const resolved = resolveOptions(options);
  const skippedForeignPaths: string[] = [];
  for (const manifestPath of resolved.manifestPaths) {
    const contents = await readExistingFile(manifestPath);
    if (contents === null) continue;
    if (isOwnedManifest(contents, resolved.launcherPath)) {
      await rm(manifestPath, { force: true });
    } else {
      skippedForeignPaths.push(manifestPath);
    }
  }

  const launcher = await readExistingFile(resolved.launcherPath);
  if (launcher !== null) {
    if (isOwnedLauncher(launcher)) {
      await rm(resolved.launcherPath, { force: true });
      // The launcher is the only reference to the installed Host copies, so
      // they are unreachable once it is gone. A running Host keeps working:
      // its script is already loaded.
      // ランチャーはインストール済み Host のコピーを参照する唯一の場所なので、ランチャーが
      // 消えればそれらには到達できなくなる。実行中の Host はスクリプトを読み込み済みなので
      // 動作し続ける。
      await rm(join(dirname(resolved.launcherPath), 'hosts'), {
        recursive: true,
        force: true,
      });
    } else {
      skippedForeignPaths.push(resolved.launcherPath);
    }
  }
  return {
    launcherPath: resolved.launcherPath,
    manifestPaths: resolved.manifestPaths,
    skippedForeignPaths,
  };
}

// 【補足】現在の登録状態を調べる（ファイルは変更しない）。ready の条件にある
// `installedPaths.length > 1` は「ランチャー + 少なくとも 1 つのマニフェスト」を意味する。
export async function statusChromeNativeHost(
  options: NativeHostInstallOptions,
): Promise<NativeHostStatus> {
  const resolved = resolveOptions(options);
  const installedPaths: string[] = [];
  const skippedForeignPaths: string[] = [];
  for (const manifestPath of resolved.manifestPaths) {
    const contents = await readExistingFile(manifestPath);
    if (contents === null) continue;
    if (isOwnedManifest(contents, resolved.launcherPath)) {
      installedPaths.push(manifestPath);
    } else {
      skippedForeignPaths.push(manifestPath);
    }
  }
  const launcher = await readExistingFile(resolved.launcherPath);
  if (launcher !== null && isOwnedLauncher(launcher)) {
    installedPaths.push(resolved.launcherPath);
  } else if (launcher !== null) {
    skippedForeignPaths.push(resolved.launcherPath);
  }
  const installation = readInstallation(launcher);
  return {
    launcherPath: resolved.launcherPath,
    manifestPaths: resolved.manifestPaths,
    installedPaths,
    skippedForeignPaths,
    protocolVersion: installation?.protocolVersion ?? null,
    hostRevision: installation?.revision ?? null,
    nativeHostPath: installation?.nativeHostPath ?? null,
    ready:
      installation !== null &&
      installedPaths.length > 1 &&
      (await pathExists(installation.nativeHostPath, constants.R_OK)) &&
      (await pathExists(resolved.launcherPath, constants.X_OK)) &&
      (await pathExists(installation.nodePath, constants.X_OK)),
  };
}

// 【補足】ランチャーの 3 行目からインストール情報 JSON を読み出して検証する。
// 形式が不正なら null（古い形式のランチャー扱い）。
function readInstallation(launcher: string | null): InstalledHost | null {
  if (launcher === null || !isOwnedLauncher(launcher)) return null;
  const line = launcher.split('\n')[2];
  if (!line?.startsWith(INSTALLATION_MARKER)) return null;
  try {
    const value = JSON.parse(
      line.slice(INSTALLATION_MARKER.length),
    ) as Partial<InstalledHost>;
    if (
      Number.isInteger(value.protocolVersion) &&
      Number.isInteger(value.revision) &&
      typeof value.nativeHostPath === 'string' &&
      isAbsolute(value.nativeHostPath) &&
      typeof value.nodePath === 'string' &&
      isAbsolute(value.nodePath)
    )
      return value as InstalledHost;
  } catch {
    // Legacy launchers are upgraded by the explicit installer.
    // 古い形式のランチャーは明示的なインストーラーの実行で更新される。
  }
  return null;
}

// Bytes scanned per extension storage file; the instance id is written once.
// 拡張機能のストレージファイル 1 つあたりに走査するバイト数の上限。インスタンス ID は 1 度だけ書かれる。
const MAX_STORAGE_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Maps extension instance ids to Chrome profiles. The extension keeps its id
 * in `chrome.storage.local`, which Chrome stores per profile under
 * `Local Extension Settings/<extension id>`; LevelDB writes the short string
 * verbatim. Unmatched ids are omitted, so callers keep their fallback.
 *
 * 日本語
 * 拡張機能のインスタンス ID を Chrome プロファイルに対応付ける。拡張機能は自身の ID を
 * `chrome.storage.local` に保存しており、Chrome はそれをプロファイルごとに
 * `Local Extension Settings/<拡張機能 ID>` 配下へ保存する。LevelDB は短い文字列をそのまま
 * （verbatim に）書き込む。一致しなかった ID は結果から省くので、呼び出し側は自前の
 * フォールバック表示を使い続けられる。
 * 【補足】手順: 各ブラウザの "Local State"（JSON）から profile.info_cache を読み、
 * Default / Profile N ディレクトリ配下の .log / .ldb ファイルをバイト列として読み込み、
 * インスタンス ID の文字列が含まれるかを単純検索する。結果は「ブラウザ名 · プロファイル名」と
 * 最後に使われたプロファイルかどうか。src/runtime.ts からプロファイル一覧表示のために呼ばれる。
 */
export async function describeChromeProfiles(
  options: Pick<NativeHostInstallOptions, 'homeDir' | 'platform'>,
  instanceIds: readonly string[],
): ReturnType<ChromeProfileDescriber> {
  const described: Awaited<ReturnType<ChromeProfileDescriber>> = new Map();
  if (instanceIds.length === 0) return described;
  const platform = options.platform ?? process.platform;
  if (!NATIVE_HOST_SUPPORTED_PLATFORMS.includes(platform)) return described;
  const { manifestPaths } = resolveOptions({
    ...options,
    nativeHostPath: '/unused',
    nodePath: '/unused',
  });
  for (const manifestPath of manifestPaths) {
    const browserRoot = dirname(dirname(manifestPath));
    const localState = await readExistingFile(join(browserRoot, 'Local State'))
      .then((contents) =>
        contents === null
          ? null
          : (JSON.parse(contents) as {
              profile?: {
                last_used?: unknown;
                info_cache?: Record<string, { name?: unknown }>;
              };
            }),
      )
      .catch(() => null);
    if (localState === null) continue;
    const browser = browserLabel(browserRoot);
    const infoCache = localState.profile?.info_cache ?? {};
    for (const profileDirectory of Object.keys(infoCache)) {
      if (!/^(Default|Profile \d+)$/.test(profileDirectory)) continue;
      // A store install and a build loaded from source store under their own
      // extension id, so both directories are searched.
      // ストアからのインストールとソースから読み込んだビルドは、それぞれ別の拡張機能 ID で
      // 保存されるため、両方のディレクトリを検索する。
      const storages = CHROME_EXTENSION_IDS.map((id) =>
        join(browserRoot, profileDirectory, 'Local Extension Settings', id),
      );
      const files: string[] = [];
      for (const storage of storages) {
        for (const file of await readdir(storage).catch(() => [] as string[]))
          files.push(join(storage, file));
      }
      for (const path of files) {
        if (!/\.(log|ldb)$/.test(path)) continue;
        const info = await stat(path).catch(() => undefined);
        if (!info?.isFile() || info.size > MAX_STORAGE_FILE_BYTES) continue;
        const bytes = await readFile(path).catch(() => undefined);
        if (bytes === undefined) continue;
        for (const id of instanceIds) {
          if (described.has(id) || !bytes.includes(id)) continue;
          const name = infoCache[profileDirectory]?.name;
          const profileName =
            typeof name === 'string' && name.trim() !== ''
              ? name.trim()
              : profileDirectory;
          described.set(id, {
            name: browser + ' · ' + profileName,
            lastUsed: localState.profile?.last_used === profileDirectory,
          });
        }
      }
    }
  }
  return described;
}

function browserLabel(browserRoot: string): string {
  if (/Chrome for Testing|google-chrome-for-testing/.test(browserRoot))
    return 'Chrome for Testing';
  if (/chromium/i.test(browserRoot)) return 'Chromium';
  return 'Chrome';
}

// 【補足】インストール先のホームディレクトリ。環境変数 QWEN_BROWSER_USE_INSTALL_HOME が
// 設定されていればそれを、なければ OS のホームディレクトリを使う（テストや隔離環境向け）。
export function nativeHostInstallHome(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = environment['QWEN_BROWSER_USE_INSTALL_HOME']?.trim();
  return resolve(configured ? configured : homedir());
}

// 【補足】オプションを正規化し、ランチャーのパスと各ブラウザ（Chrome / Chrome for Testing /
// Chromium）のマニフェストのパスを OS ごとに決定する。非対応 OS や相対パスはエラー。
function resolveOptions(options: NativeHostInstallOptions): {
  nativeHostPath: string;
  nodePath: string;
  launcherPath: string;
  manifestPaths: string[];
} {
  const platform = options.platform ?? process.platform;
  if (!NATIVE_HOST_SUPPORTED_PLATFORMS.includes(platform)) {
    throw new Error(
      'Automatic Native Messaging installation supports macOS and Linux',
    );
  }
  const homeDir = resolve(options.homeDir ?? nativeHostInstallHome());
  const nativeHostPath = options.nativeHostPath;
  const nodePath = options.nodePath ?? process.execPath;
  if (!isAbsolute(nativeHostPath) || !isAbsolute(nodePath)) {
    throw new Error('Native Host and Node paths must be absolute');
  }
  const manifestRoots =
    platform === 'darwin'
      ? [
          'Library/Application Support/Google/Chrome/NativeMessagingHosts',
          'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts',
          'Library/Application Support/Chromium/NativeMessagingHosts',
        ]
      : [
          '.config/google-chrome/NativeMessagingHosts',
          '.config/google-chrome-for-testing/NativeMessagingHosts',
          '.config/chromium/NativeMessagingHosts',
        ];
  return {
    nativeHostPath,
    nodePath,
    // Not `native-host.sh`: protocol 2 installers own and rewrite that path.
    // `native-host.sh` ではない: そのパスはプロトコル 2 のインストーラーが所有し書き換えるため。
    launcherPath: join(homeDir, '.qwen/browser-use/host.sh'),
    manifestPaths: manifestRoots.map((root) =>
      join(homeDir, root, MANIFEST_FILE),
    ),
  };
}

// 【補足】各ブラウザ用のマニフェスト JSON を書き出す。マニフェストが未作成で、かつブラウザの
// 設定ディレクトリ自体が存在しない（そのブラウザが未インストール）場合と、既存マニフェストが
// 他者のものの場合はスキップする。
async function writeManifests(
  resolved: ReturnType<typeof resolveOptions>,
): Promise<void> {
  const manifest =
    JSON.stringify(
      {
        name: CHROME_NATIVE_HOST_NAME,
        description: 'Qwen Browser Use',
        path: resolved.launcherPath,
        type: 'stdio',
        allowed_origins: ALLOWED_ORIGINS,
      },
      null,
      2,
    ) + '\n';
  for (const manifestPath of resolved.manifestPaths) {
    const existing = await readExistingFile(manifestPath);
    if (
      existing === null
        ? !(await pathExists(dirname(dirname(manifestPath))))
        : !isOwnedManifest(existing, resolved.launcherPath)
    )
      continue;
    await mkdir(dirname(manifestPath), { recursive: true });
    await atomicWrite(manifestPath, manifest, 0o600, existing);
  }
}

// 【補足】マニフェストが自分のもの（名前・type・ランチャーのパスが一致し、許可 origin が
// すべて自分の拡張機能）かを判定する。JSON 解析に失敗したら他者のものとみなす。
function isOwnedManifest(contents: string, launcherPath: string): boolean {
  try {
    const value = JSON.parse(contents) as Record<string, unknown>;
    return (
      value['name'] === CHROME_NATIVE_HOST_NAME &&
      value['type'] === 'stdio' &&
      value['path'] === launcherPath &&
      Array.isArray(value['allowed_origins']) &&
      value['allowed_origins'].length > 0 &&
      // A registration listing only some of our origins is an older install of
      // ours to upgrade; one naming any other extension belongs to someone else.
      // 自分の origin の一部だけを列挙した登録は、更新すべき自分の古いインストールである。
      // それ以外の拡張機能を 1 つでも含むものは他者の登録とみなす。
      value['allowed_origins'].every((origin) =>
        ALLOWED_ORIGINS.includes(origin as string),
      )
    );
  } catch {
    return false;
  }
}

function isOwnedLauncher(contents: string): boolean {
  return contents.startsWith('#!/bin/sh\n' + LAUNCHER_MARKER + '\n');
}

// 【補足】ファイルを読む。存在しない（ENOENT）場合だけ null を返し、それ以外の I/O エラーは再送出する。
async function readExistingFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// 【補足】原子的（atomic）な書き込み。内容が同じなら権限だけ直して終了。異なる場合は
// ランダム名の一時ファイルに書いて rename で置き換える（途中状態のファイルを Chrome が
// 読まないようにするため）。finally で一時ファイルを必ず掃除する。
async function atomicWrite(
  target: string,
  contents: string,
  mode: number,
  existingContents: string | null,
): Promise<void> {
  if (existingContents === contents) {
    if (((await stat(target)).mode & 0o777) !== mode) {
      await chmod(target, mode);
    }
    return;
  }
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, contents, { mode });
    await chmod(temporary, mode);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function pathExists(
  path: string,
  mode = constants.F_OK,
): Promise<boolean> {
  return await access(path, mode).then(
    () => true,
    () => false,
  );
}

// 【補足】シェル用のシングルクォートエスケープ（' を '\'' に置換）。パスに空白や記号が
// 含まれてもランチャーの exec 行が壊れない・コマンド注入されないようにする。
function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

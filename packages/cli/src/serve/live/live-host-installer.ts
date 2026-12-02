/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: macOS 用ネイティブアプリ「Qwen Live Host」（Live 機能でマイク/スピーカー/画面を扱う
// 常駐アプリ）の検査・ダウンロード・インストール・起動を行う。
// - server.ts で `new LiveHostInstaller(...)` が作られ、live-setup-controller.ts の Live セットアップ処理から
//   refresh() / ensureInstalled() / launch() が呼ばれる。
// - ダウンロードはマニフェスト（バージョン・各アーキテクチャの zip のサイズと SHA-256）を取得し、
//   OSS（阿里雲）→ GitHub Releases の順でフォールバックする。
// - 改ざん対策として、サイズ・SHA-256・バンドル ID・Apple のコード署名（Developer ID と Team ID）・
//   Gatekeeper（spctl）をすべて検証してから /Applications に配置する。
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { LIVE_HOST_PROTOCOL_VERSION } from './types.js';

// 【補足】コールバック形式の execFile を Promise 形式に変換（await できるようにする）。
// execFile はシェルを介さずにコマンドを実行するので、引数のシェルインジェクションが起きない。
const execFileAsync = promisify(execFile);

// 【補足】定数: バンドル ID、署名に期待する Apple Team ID、インストール先、配布元 URL（OSS と GitHub）、
// マニフェスト名、タイムアウト（マニフェスト 5 分・本体 60 分・外部コマンド 2 分）、最大ダウンロードサイズ（512 MiB）、
// SHA-256 とバージョン（semver 形式）の検証用正規表現。
export const LIVE_HOST_BUNDLE_ID = 'com.alibaba.qwen-code.live-host';
export const LIVE_HOST_TEAM_IDENTIFIER = 'NF4574S59H';
export const LIVE_HOST_APP_PATH = '/Applications/Qwen Live Host.app';
export const LIVE_HOST_OSS_BASE_URL =
  'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/live-host';
export const LIVE_HOST_RELEASE_BASE_URL =
  'https://github.com/QwenLM/qwen-code/releases/download/live-host-latest';
export const LIVE_HOST_MANIFEST_NAME = 'Qwen-Live-Host-manifest.json';
export const LIVE_HOST_MANIFEST_FETCH_TIMEOUT_MS = 5 * 60 * 1000;
export const LIVE_HOST_DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;

const LIVE_HOST_APP_NAME = 'Qwen Live Host.app';
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export type LiveHostArchitecture = 'arm64' | 'x64';

// 【補足】インストール状態。UI（Live セットアップ画面）に進捗として表示される。
// missing → checking → downloading → verifying → installing → launching → installed、失敗時は error。
export type LiveHostInstallState =
  | 'missing'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'launching'
  | 'installed'
  | 'error';

// 【補足】状態とともに、バージョン、ダウンロード進捗（0〜1）、エラーメッセージ、再試行可能かを持つ。
export interface LiveHostInstallStatus {
  state: LiveHostInstallState;
  version?: string;
  progress?: number;
  message?: string;
  retryable?: boolean;
}

export interface LiveHostReleaseAsset {
  name: string;
  size: number;
  sha256: string;
}

// 【補足】配布マニフェスト（JSON）の型。schemaVersion: 1 はリテラル型で、値が 1 以外なら型エラーになる。
// assets は `Record<'arm64' | 'x64', Asset>` なので両アーキテクチャ分が必須。
export interface LiveHostReleaseManifest {
  schemaVersion: 1;
  version: string;
  protocolVersion: number;
  bundleId: string;
  assets: Record<LiveHostArchitecture, LiveHostReleaseAsset>;
}

interface InstalledLiveHost {
  version: string;
  protocolVersion: number;
}

// 【補足】依存の注入口（テストで macOS 以外の環境から差し替えるため）。省略時は実際の OS 操作を使う。
export interface LiveHostInstallerDeps {
  platform?: NodeJS.Platform;
  architecture?: string;
  inspectInstalled?: () => Promise<InstalledLiveHost | undefined>;
  installLatest?: (
    architecture: LiveHostArchitecture,
    onStatus: (status: LiveHostInstallStatus) => void,
  ) => Promise<InstalledLiveHost>;
  launch?: () => Promise<void>;
}

// 【補足】`codesign -dv` の出力に「Developer ID Application」の署名者と期待する TeamIdentifier が含まれるか判定する。
// 正規表現の `m` フラグで ^ / $ が各行の先頭/末尾にマッチする。
export function isExpectedLiveHostSignature(output: string): boolean {
  return (
    /^Authority=Developer ID Application:/m.test(output) &&
    new RegExp(`^TeamIdentifier=${LIVE_HOST_TEAM_IDENTIFIER}$`, 'm').test(
      output,
    )
  );
}

function architecture(value: string): LiveHostArchitecture {
  if (value === 'arm64' || value === 'x64') return value;
  throw new Error(`Qwen Live Host is unavailable for architecture ${value}.`);
}

// 【補足】`value is Record<...>` は型ガード（type predicate）。true を返した分岐では value の型が絞り込まれる。
// Java の instanceof によるスマートキャストに近いが、判定ロジックを自分で書ける点が異なる。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAsset(
  value: unknown,
  expectedName: string,
): LiveHostReleaseAsset {
  if (!isRecord(value)) throw new Error('Live Host manifest asset is invalid.');
  const name = value['name'];
  const size = value['size'];
  const sha256 = value['sha256'];
  if (
    name !== expectedName ||
    !Number.isSafeInteger(size) ||
    Number(size) <= 0 ||
    Number(size) > MAX_DOWNLOAD_BYTES ||
    typeof sha256 !== 'string' ||
    !SHA256_PATTERN.test(sha256)
  ) {
    throw new Error('Live Host manifest asset is invalid.');
  }
  return { name, size: Number(size), sha256 };
}

// 【補足】マニフェストを検証して型付きオブジェクトに変換する。スキーマ版・バージョン書式・プロトコル版
// （デーモン側の LIVE_HOST_PROTOCOL_VERSION と完全一致）・バンドル ID が合わなければ「非互換」として拒否する。
export function parseLiveHostReleaseManifest(
  value: unknown,
): LiveHostReleaseManifest {
  if (!isRecord(value) || !isRecord(value['assets'])) {
    throw new Error('Live Host manifest is invalid.');
  }
  const version = value['version'];
  if (
    value['schemaVersion'] !== 1 ||
    typeof version !== 'string' ||
    !VERSION_PATTERN.test(version) ||
    value['protocolVersion'] !== LIVE_HOST_PROTOCOL_VERSION ||
    value['bundleId'] !== LIVE_HOST_BUNDLE_ID
  ) {
    throw new Error('Live Host manifest is incompatible.');
  }
  return {
    schemaVersion: 1,
    version,
    protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    bundleId: LIVE_HOST_BUNDLE_ID,
    assets: {
      arm64: parseAsset(value['assets']['arm64'], 'Qwen-Live-Host-arm64.zip'),
      x64: parseAsset(value['assets']['x64'], 'Qwen-Live-Host-x64.zip'),
    },
  };
}

async function run(file: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(file, args, {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

// 【補足】macOS の plutil でアプリの Info.plist から値（バンドル ID、バージョン等）を取り出す。
async function readBundleValue(appPath: string, key: string): Promise<string> {
  return await run('/usr/bin/plutil', [
    '-extract',
    key,
    'raw',
    '-o',
    '-',
    path.join(appPath, 'Contents', 'Info.plist'),
  ]);
}

// 【補足】アプリバンドルを検査する。手順:
// 1. シンボリックリンクでない実ディレクトリか。
// 2. Info.plist のバンドル ID とバージョンが正しいか。プロトコル版（QwenLiveProtocolVersion）が無ければ 0 扱い。
// 3. `codesign --verify --deep --strict` で署名の完全性を確認。
// 4. `codesign -dv` の出力（stderr に出る）で署名者と Team ID を確認。
// 5. `spctl -a -t exec` で Gatekeeper の実行許可（公証済みか等）を確認。
// どれかに失敗すると例外。存在しなければ lstat の ENOENT がそのまま伝わる。
async function inspectApp(appPath: string): Promise<InstalledLiveHost> {
  const stat = await fsp.lstat(appPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Qwen Live Host installation is not a regular app bundle.');
  }
  const bundleId = await readBundleValue(appPath, 'CFBundleIdentifier');
  if (bundleId !== LIVE_HOST_BUNDLE_ID) {
    throw new Error('Qwen Live Host bundle identity is invalid.');
  }
  const version = await readBundleValue(appPath, 'CFBundleShortVersionString');
  if (!VERSION_PATTERN.test(version)) {
    throw new Error('Qwen Live Host version is invalid.');
  }
  const rawProtocolVersion = await readBundleValue(
    appPath,
    'QwenLiveProtocolVersion',
  ).catch(() => '0');
  const protocolVersion = Number(rawProtocolVersion);
  await run('/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    '--verbose=2',
    appPath,
  ]);
  const signature = await execFileAsync(
    '/usr/bin/codesign',
    ['-dv', '--verbose=4', appPath],
    {
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    },
  );
  const signatureOutput = `${signature.stdout}${signature.stderr}`;
  if (!isExpectedLiveHostSignature(signatureOutput)) {
    throw new Error('Qwen Live Host signing identity is invalid.');
  }
  await run('/usr/sbin/spctl', ['-a', '-t', 'exec', appPath]);
  return {
    version,
    protocolVersion: Number.isSafeInteger(protocolVersion)
      ? protocolVersion
      : 0,
  };
}

// 【補足】インストール済みアプリが現在のデーモンと同じプロトコル版か。違えば再インストールが必要。
function isCompatibleInstalledHost(host: InstalledLiveHost): boolean {
  return host.protocolVersion === LIVE_HOST_PROTOCOL_VERSION;
}

async function inspectInstalledHost(): Promise<InstalledLiveHost | undefined> {
  try {
    return await inspectApp(LIVE_HOST_APP_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// 【補足】マニフェストの取得先 URL を [OSS, GitHub] の順で返す（OSS は latest/ 配下、GitHub は固定タグ
// live-host-latest）。下の resolveLiveHostAssetUrls() は本体 zip の URL を同じ順で返し、OSS 側は
// バージョン別ディレクトリ（v<version>/）になる。downloadLiveHostRelease() は同じ index のマニフェストと本体を組で使う。
export function resolveLiveHostManifestUrls(): [string, string] {
  return [
    `${LIVE_HOST_OSS_BASE_URL}/latest/${LIVE_HOST_MANIFEST_NAME}`,
    `${LIVE_HOST_RELEASE_BASE_URL}/${LIVE_HOST_MANIFEST_NAME}`,
  ];
}

export function resolveLiveHostAssetUrls(
  version: string,
  assetName: string,
): [string, string] {
  return [
    `${LIVE_HOST_OSS_BASE_URL}/v${version}/${assetName}`,
    `${LIVE_HOST_RELEASE_BASE_URL}/${assetName}`,
  ];
}

async function fetchManifest(
  url: string,
  fetchImpl: typeof fetch,
): Promise<LiveHostReleaseManifest> {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(LIVE_HOST_MANIFEST_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Live Host manifest download failed (${response.status}).`);
  }
  return parseLiveHostReleaseManifest(await response.json());
}

// 【補足】本体 zip をストリーミングでダウンロードし、ファイルに書き出しつつ検証する:
// - Content-Length がマニフェストのサイズと違えば即中止。
// - Transform ストリーム（guard）で受信バイト数を数え、上限超過なら中止。同時に SHA-256 を計算し、進捗を通知。
// - pipeline() は Web ストリーム（fetch の body）→ guard → ファイルを繋ぎ、どこかでエラーが起きれば全体を破棄する。
// - 'wx' フラグで既存ファイルを上書きしない。最後にサイズとハッシュがマニフェストと一致するか確認する。
async function downloadAsset(
  asset: LiveHostReleaseAsset,
  url: string,
  destination: string,
  onProgress: (progress: number) => void,
  fetchImpl: typeof fetch,
): Promise<void> {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(LIVE_HOST_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Live Host download failed (${response.status}).`);
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (
    Number.isFinite(contentLength) &&
    contentLength > 0 &&
    contentLength !== asset.size
  ) {
    await response.body.cancel().catch(() => {});
    throw new Error('Live Host download size does not match its manifest.');
  }
  const hash = createHash('sha256');
  let received = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      if (received > asset.size || received > MAX_DOWNLOAD_BYTES) {
        callback(new Error('Live Host download exceeded its manifest size.'));
        return;
      }
      hash.update(chunk);
      onProgress(Math.min(1, received / asset.size));
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
    guard,
    fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
  );
  if (received !== asset.size || hash.digest('hex') !== asset.sha256) {
    throw new Error('Live Host checksum verification failed.');
  }
}

// 【補足】OSS → GitHub の順にマニフェスト取得と本体ダウンロードを試し、最初に成功したものを返す。
// 各試行の前に保存先を消して前回の残骸を除く。全て失敗したら各経路のエラーを AggregateError にまとめて投げる。
export async function downloadLiveHostRelease(
  currentArchitecture: LiveHostArchitecture,
  destination: string,
  onProgress: (progress: number) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  manifest: LiveHostReleaseManifest;
  asset: LiveHostReleaseAsset;
}> {
  const manifestUrls = resolveLiveHostManifestUrls();
  const labels = ['OSS', 'GitHub'];
  const errors: Error[] = [];

  for (let index = 0; index < manifestUrls.length; index += 1) {
    try {
      await fsp.rm(destination, { force: true });
      const manifest = await fetchManifest(manifestUrls[index], fetchImpl);
      const asset = manifest.assets[currentArchitecture];
      const assetUrl = resolveLiveHostAssetUrls(manifest.version, asset.name)[
        index
      ];
      await downloadAsset(asset, assetUrl, destination, onProgress, fetchImpl);
      return { manifest, asset };
    } catch (error) {
      errors.push(
        new Error(`${labels[index]}: ${errorMessage(error)}`, { cause: error }),
      );
    }
  }

  await fsp.rm(destination, { force: true });
  throw new AggregateError(
    errors,
    `Qwen Live Host download failed. ${errors
      .map((error) => error.message)
      .join(' ')}`,
  );
}

// 【補足】最新版をインストールする。手順:
// 1. 一時ディレクトリに zip をダウンロード（進捗を onStatus で通知）。
// 2. ditto で展開し、展開したアプリを inspectApp() で検証、バージョンとプロトコル版がマニフェストと一致するか確認。
// 3. /Applications 内の一時名（.install-<uuid>.app）へコピーして再検証（同一ボリューム上で rename するため）。
// 4. 既存アプリを .backup-<uuid>.app に退避し、一時名から正式パスへ rename、最終検証。
// 5. 成功したら退避分を削除。失敗したら新しいアプリを消して退避分を戻す（ロールバック）。
// finally で一時コピーと一時ディレクトリを必ず片付ける。
async function installLatestHost(
  currentArchitecture: LiveHostArchitecture,
  onStatus: (status: LiveHostInstallStatus) => void,
): Promise<InstalledLiveHost> {
  const temporaryDirectory = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-live-host-'),
  );
  const archivePath = path.join(temporaryDirectory, 'Qwen-Live-Host.zip');
  const extractedPath = path.join(temporaryDirectory, 'extracted');
  const candidatePath = path.join(extractedPath, LIVE_HOST_APP_NAME);
  const stagingPath = `/Applications/.Qwen Live Host.install-${randomUUID()}.app`;
  const backupPath = `/Applications/.Qwen Live Host.backup-${randomUUID()}.app`;
  let movedExisting = false;
  let installedCandidate = false;
  try {
    onStatus({ state: 'downloading', progress: 0 });
    const { manifest } = await downloadLiveHostRelease(
      currentArchitecture,
      archivePath,
      (progress) => {
        onStatus({ state: 'downloading', progress });
      },
    );
    onStatus({ state: 'verifying' });
    await fsp.mkdir(extractedPath, { mode: 0o700 });
    await run('/usr/bin/ditto', ['-x', '-k', archivePath, extractedPath]);
    const candidate = await inspectApp(candidatePath);
    if (
      candidate.version !== manifest.version ||
      !isCompatibleInstalledHost(candidate)
    ) {
      throw new Error('Live Host package version does not match its manifest.');
    }
    onStatus({ state: 'installing', version: manifest.version });
    await run('/usr/bin/ditto', [candidatePath, stagingPath]);
    await inspectApp(stagingPath);
    try {
      await fsp.rename(LIVE_HOST_APP_PATH, backupPath);
      movedExisting = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await fsp.rename(stagingPath, LIVE_HOST_APP_PATH);
    installedCandidate = true;
    const installed = await inspectApp(LIVE_HOST_APP_PATH);
    if (
      installed.version !== manifest.version ||
      !isCompatibleInstalledHost(installed)
    ) {
      throw new Error('Installed Live Host version is invalid.');
    }
    if (movedExisting) {
      await fsp.rm(backupPath, { recursive: true, force: true });
    }
    return installed;
  } catch (error) {
    if (installedCandidate) {
      await fsp.rm(LIVE_HOST_APP_PATH, { recursive: true, force: true });
    }
    if (movedExisting) {
      await fsp.rename(backupPath, LIVE_HOST_APP_PATH).catch(() => {});
    }
    throw error;
  } finally {
    await fsp.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function launchInstalledHost(): Promise<void> {
  await run('/usr/bin/open', [LIVE_HOST_APP_PATH]);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'Qwen Live Host setup failed.';
}

// 【補足】インストーラー本体（状態を持つクラス）。status は最新の状態、operation は進行中のインストール処理。
// 同時に複数のインストールが走らないよう、進行中なら同じ Promise を返して合流させる（単一実行の保証）。
export class LiveHostInstaller {
  private status: LiveHostInstallStatus = { state: 'missing' };
  private operation: Promise<LiveHostInstallStatus> | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly currentArchitecture: string;
  private readonly inspectInstalled: () => Promise<
    InstalledLiveHost | undefined
  >;
  private readonly installLatest: NonNullable<
    LiveHostInstallerDeps['installLatest']
  >;
  private readonly launchHost: () => Promise<void>;

  constructor(deps: LiveHostInstallerDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.currentArchitecture = deps.architecture ?? process.arch;
    this.inspectInstalled = deps.inspectInstalled ?? inspectInstalledHost;
    this.installLatest = deps.installLatest ?? installLatestHost;
    this.launchHost = deps.launch ?? launchInstalledHost;
  }

  // 【補足】スプレッド `{ ...this.status }` で浅いコピーを返し、呼び出し側が内部状態を書き換えられないようにする。
  getStatus(): LiveHostInstallStatus {
    return { ...this.status };
  }

  // 【補足】インストール状況を再確認するだけ（インストールはしない）。macOS 以外は再試行不可のエラー。
  async refresh(): Promise<LiveHostInstallStatus> {
    if (this.operation) return await this.operation;
    if (this.platform !== 'darwin') {
      return this.setError('Qwen Live Host is available only on macOS.', false);
    }
    this.status = { state: 'checking' };
    try {
      const installed = await this.inspectInstalled();
      this.status =
        installed && isCompatibleInstalledHost(installed)
          ? { state: 'installed', version: installed.version }
          : { state: 'missing' };
    } catch (error) {
      this.setError(errorMessage(error), true);
    }
    return this.getStatus();
  }

  // 【補足】必要ならインストールして起動する。force=true なら既存の互換版があっても再インストールする。
  // finally で、自分が登録した operation のときだけクリアする（後続の別操作を誤って消さないため）。
  ensureInstalled(force = false): Promise<LiveHostInstallStatus> {
    if (this.operation) return this.operation;
    const operation = this.runInstall(force).finally(() => {
      if (this.operation === operation) this.operation = undefined;
    });
    this.operation = operation;
    return operation;
  }

  // 【補足】インストール済みアプリを起動するだけ。未インストールや非互換なら再試行可能なエラーを返す。
  // エラーは例外として投げず、状態（state: 'error'）として返すのがこのクラスの方針。
  async launch(): Promise<LiveHostInstallStatus> {
    if (this.platform !== 'darwin') {
      return this.setError('Qwen Live Host is available only on macOS.', false);
    }
    if (this.operation) return await this.operation;
    try {
      const installed = await this.inspectInstalled();
      if (!installed)
        return this.setError('Qwen Live Host is not installed.', true);
      if (!isCompatibleInstalledHost(installed)) {
        return this.setError(
          `Qwen Live Host protocol v${installed.protocolVersion} is incompatible; v${LIVE_HOST_PROTOCOL_VERSION} is required.`,
          true,
        );
      }
      this.status = { state: 'launching', version: installed.version };
      await this.launchHost();
      this.status = { state: 'installed', version: installed.version };
    } catch (error) {
      this.setError(errorMessage(error), true);
    }
    return this.getStatus();
  }

  // 【補足】ensureInstalled() の本体。互換なインストール済みアプリがあればそれを使い、無ければ（`??` の右側で）
  // installLatest() を呼ぶ。途中経過の状態は onStatus コールバックで this.status に反映される。
  private async runInstall(force: boolean): Promise<LiveHostInstallStatus> {
    if (this.platform !== 'darwin') {
      return this.setError('Qwen Live Host is available only on macOS.', false);
    }
    let currentArchitecture: LiveHostArchitecture;
    try {
      currentArchitecture = architecture(this.currentArchitecture);
      this.status = { state: 'checking' };
      const installed = force ? undefined : await this.inspectInstalled();
      const ready =
        (installed && isCompatibleInstalledHost(installed)
          ? installed
          : undefined) ??
        (await this.installLatest(currentArchitecture, (status) => {
          this.status = { ...status };
        }));
      this.status = { state: 'launching', version: ready.version };
      await this.launchHost();
      this.status = { state: 'installed', version: ready.version };
    } catch (error) {
      this.setError(errorMessage(error), true);
    }
    return this.getStatus();
  }

  private setError(message: string, retryable: boolean): LiveHostInstallStatus {
    this.status = { state: 'error', message, retryable };
    return this.getStatus();
  }
}

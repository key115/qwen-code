/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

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
import {
  liveMessage,
  liveText,
  type LiveMessageKey,
  type LiveMessageParams,
} from '../i18n/messages.js';

// 【補足】このファイルの役割: macOS 用 Host アプリ「Qwen Live Host.app」（packages/live-host の配布物）の
// 導入状態の確認・ダウンロード・検証・インストール・起動を行う。
// - 呼び出し元: packages/qwen-live/src/daemon.ts の serveSetup()（GET /live/setup → refresh()、
//   POST /live/setup/install → ensureInstalled(true)、それ以外 → launch()）と、
//   packages/qwen-live/src/init.ts の runInit()（初期セットアップ時の確認・インストール）。
// - 配布元は 2 系統: Alibaba Cloud OSS（第一候補）と GitHub Releases（予備）。マニフェスト JSON で
//   バージョン・プロトコル版・アーキテクチャ別 zip のサイズと SHA-256 を取得し、ダウンロード内容を照合する。
// - セキュリティ: SHA-256 照合に加え、macOS の codesign（署名検証と Team ID 照合）・spctl（Gatekeeper 評価）で
//   アプリの正当性を確認してから /Applications に配置する。外部コマンドは execFile で絶対パス指定し、シェルを介さない。
// - テスト: packages/qwen-live/src/host/live-host-installer.test.ts

// 【補足】インストーラー内部のエラー。メッセージキーとパラメータを保持し、Error.message には英語文言を入れる。
// 利用者向けの表示時は errorMessage() で liveMessage()（言語非依存のエンコード文字列）に変換され、
// 表示側（Host UI や init.ts）が displayLiveMessage() で各言語に翻訳する。
// 【補足】constructor 引数の `readonly messageKey` は TypeScript の「パラメータプロパティ」で、
// 宣言とフィールド代入を一度に行う（Java でフィールド宣言 + this.x = x を書くのと同じ）。
class InstallerError extends Error {
  constructor(
    readonly messageKey: LiveMessageKey,
    readonly messageParams: LiveMessageParams = {},
  ) {
    super(liveText('en', messageKey, messageParams));
  }
}

// 【補足】コールバック形式の execFile を Promise 化したもの（await で使えるようにする）。
const execFileAsync = promisify(execFile);

// 【補足】定数:
// - LIVE_HOST_BUNDLE_ID / LIVE_HOST_TEAM_IDENTIFIER: 期待するアプリのバンドル ID と Apple 開発者 Team ID。
//   これと異なる署名・ID のアプリは偽物として拒否する（types.ts にも同じバンドル ID の定数がある）。
// - LIVE_HOST_APP_PATH: インストール先（固定）。
// - *_BASE_URL / LIVE_HOST_MANIFEST_NAME: マニフェストと zip の取得元（OSS と GitHub Releases）。
// - *_TIMEOUT_MS: マニフェスト取得 5 分、zip ダウンロード 60 分、外部コマンド 2 分のタイムアウト。
// - MAX_DOWNLOAD_BYTES: zip の上限 512MiB（異常に大きいマニフェスト値・応答を拒否）。
// - SHA256_PATTERN / VERSION_PATTERN: マニフェストのハッシュ値とセマンティックバージョン（例: 1.2.3、1.2.3-beta.1）の形式。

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

// 【補足】配布 zip が用意されている CPU アーキテクチャ（Apple Silicon と Intel）。
export type LiveHostArchitecture = 'arm64' | 'x64';

// 【補足】インストール処理の状態。missing（未導入）→ checking → downloading → verifying → installing
// → launching → installed と進み、失敗時は error。daemon.ts の /live/setup 応答として Host / UI に返る。

export type LiveHostInstallState =
  | 'missing'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'launching'
  | 'installed'
  | 'error';

// 【補足】状態のスナップショット。progress は downloading 中の進捗（0〜1）、retryable は再試行で直る見込みがあるか
// （macOS 以外など恒久的に不可能な場合は false）。
export interface LiveHostInstallStatus {
  state: LiveHostInstallState;
  version?: string;
  progress?: number;
  message?: string;
  retryable?: boolean;
}

// 【補足】マニフェストに記載された配布ファイル（zip）の名前・サイズ・SHA-256。
export interface LiveHostReleaseAsset {
  name: string;
  size: number;
  sha256: string;
}

// 【補足】マニフェスト JSON の形（schemaVersion は 1 固定）。parseLiveHostReleaseManifest() で検証後に得られる。
export interface LiveHostReleaseManifest {
  schemaVersion: 1;
  version: string;
  protocolVersion: number;
  bundleId: string;
  assets: Record<LiveHostArchitecture, LiveHostReleaseAsset>;
}

// 【補足】インストール済み（または検証した候補の）アプリから読み取った情報。
interface InstalledLiveHost {
  version: string;
  protocolVersion: number;
}

// 【補足】LiveHostInstaller の依存注入（DI）用オプション。テストで OS 判定・アーキテクチャ・検査・
// インストール・起動を差し替えるために使う。省略時は本物の実装（process.platform、inspectInstalledHost() など）。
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

// 【補足】`codesign -dv --verbose=4` の出力に、Developer ID Application 証明書で署名されていること
// （Authority 行）と、期待する Team ID（TeamIdentifier 行）が含まれるかを判定する。
// 正規表現の `m` フラグで ^ $ が各行の先頭・末尾にマッチする。
export function isExpectedLiveHostSignature(output: string): boolean {
  return (
    /^Authority=Developer ID Application:/m.test(output) &&
    new RegExp(`^TeamIdentifier=${LIVE_HOST_TEAM_IDENTIFIER}$`, 'm').test(
      output,
    )
  );
}

// 【補足】process.arch の値を対応アーキテクチャに絞り込む。それ以外（例: ia32）は例外。
function architecture(value: string): LiveHostArchitecture {
  if (value === 'arm64' || value === 'x64') return value;
  throw new InstallerError('installer.architecture', { architecture: value });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】マニフェストの assets 要素を検証する。ファイル名が期待どおりか、サイズが 1〜MAX_DOWNLOAD_BYTES の
// 安全な整数か、sha256 が 16 進 64 文字かを確認する（外部から取得した JSON なので型を信用しない）。
function parseAsset(
  value: unknown,
  expectedName: string,
): LiveHostReleaseAsset {
  if (!isRecord(value)) throw new InstallerError('installer.assetInvalid');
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
    throw new InstallerError('installer.assetInvalid');
  }
  return { name, size: Number(size), sha256 };
}

// 【補足】マニフェスト JSON（unknown）を検証して LiveHostReleaseManifest に変換する。
// schemaVersion・バージョン形式・プロトコル版（LIVE_HOST_PROTOCOL_VERSION と一致）・バンドル ID が
// 合わなければ「非互換」として例外にする。つまりデーモンと同じプロトコル版の Host しか入れない。
export function parseLiveHostReleaseManifest(
  value: unknown,
): LiveHostReleaseManifest {
  if (!isRecord(value) || !isRecord(value['assets'])) {
    throw new InstallerError('installer.manifestInvalid');
  }
  const version = value['version'];
  if (
    value['schemaVersion'] !== 1 ||
    typeof version !== 'string' ||
    !VERSION_PATTERN.test(version) ||
    value['protocolVersion'] !== LIVE_HOST_PROTOCOL_VERSION ||
    value['bundleId'] !== LIVE_HOST_BUNDLE_ID
  ) {
    throw new InstallerError('installer.manifestIncompatible');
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

// 【補足】外部コマンドを実行して標準出力（前後の空白を除去）を返す。execFile はシェルを経由しないので、
// 引数にスペースを含むパス（"Qwen Live Host.app"）もそのまま安全に渡せる。終了コード非 0 やタイムアウトは例外になる。
async function run(file: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(file, args, {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

// 【補足】アプリの Contents/Info.plist から指定キーの値を plutil で取り出す。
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

// 【補足】指定パスのアプリが正規の Qwen Live Host かを検査し、バージョンとプロトコル版を返す。手順:
// 1. lstat で実体のディレクトリか確認（シンボリックリンクは拒否）。存在しなければ ENOENT の例外。
// 2. Info.plist の CFBundleIdentifier がバンドル ID と一致するか。
// 3. CFBundleShortVersionString がバージョン形式か。
// 4. 独自キー QwenLiveProtocolVersion を読む（無い古いアプリは 0 扱い → 非互換になる）。
// 5. codesign --verify --deep --strict で署名の完全性を検証。
// 6. codesign -dv の出力（情報は stderr に出るため stdout と連結）で発行元と Team ID を確認。
// 7. spctl -a -t exec で Gatekeeper の評価（公証済みか等）を通るか確認。
// いずれか失敗すると例外を投げる。
async function inspectApp(appPath: string): Promise<InstalledLiveHost> {
  const stat = await fsp.lstat(appPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new InstallerError('installer.bundleInvalid');
  }
  const bundleId = await readBundleValue(appPath, 'CFBundleIdentifier');
  if (bundleId !== LIVE_HOST_BUNDLE_ID) {
    throw new InstallerError('installer.identityInvalid');
  }
  const version = await readBundleValue(appPath, 'CFBundleShortVersionString');
  if (!VERSION_PATTERN.test(version)) {
    throw new InstallerError('installer.versionInvalid');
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
    throw new InstallerError('installer.signatureInvalid');
  }
  await run('/usr/sbin/spctl', ['-a', '-t', 'exec', appPath]);
  return {
    version,
    protocolVersion: Number.isSafeInteger(protocolVersion)
      ? protocolVersion
      : 0,
  };
}

// 【補足】プロトコル版がデーモンと一致すれば互換。バージョン番号自体の新旧は見ない。
function isCompatibleInstalledHost(host: InstalledLiveHost): boolean {
  return host.protocolVersion === LIVE_HOST_PROTOCOL_VERSION;
}

// 【補足】/Applications のアプリを検査する。未インストール（ENOENT）は undefined、それ以外の失敗（署名不正など）は例外。
// `(error as NodeJS.ErrnoException).code` は型アサーションで、Node のシステムエラーの code プロパティを読むためのもの。
async function inspectInstalledHost(): Promise<InstalledLiveHost | undefined> {
  try {
    return await inspectApp(LIVE_HOST_APP_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// 【補足】マニフェストと zip の URL を [OSS, GitHub] の順のタプル（固定長配列）で返す。
// downloadLiveHostRelease() は同じインデックスの組（OSS のマニフェスト → OSS の zip）で取得する。
// OSS は v<version> のディレクトリ、GitHub は live-host-latest タグ固定の URL。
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

// 【補足】マニフェストを取得して検証する。AbortSignal.timeout() でタイムアウト付きの中断シグナル（AbortSignal）を渡す。
// HTTP エラー時は応答ボディを cancel してから例外にする（未読ボディによる接続の占有を避けるため）。
async function fetchManifest(
  url: string,
  fetchImpl: typeof fetch,
): Promise<LiveHostReleaseManifest> {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(LIVE_HOST_MANIFEST_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new InstallerError('installer.manifestDownload', {
      status: response.status,
    });
  }
  return parseLiveHostReleaseManifest(await response.json());
}

// 【補足】zip をストリーミングでダウンロードし、サイズと SHA-256 を検証しながら destination に書く。手順:
// 1. HTTP エラーやボディ無しなら例外。Content-Length がマニフェストのサイズと違えば即座に中止。
// 2. Transform ストリーム（guard）で各チャンクを受け取り、累計サイズの上限チェック・ハッシュ更新・進捗通知をする。
// 3. pipeline() で「Web ストリーム → Node の Readable（Readable.fromWeb）→ guard → ファイル書き込み」をつなぐ。
//    pipeline はどこかでエラーが出ると全ストリームを破棄して例外にする。
//    書き込みは 'wx'（既存ファイルがあれば失敗）・0o600。
// 4. 最後に総サイズとハッシュ値がマニフェストと一致するか確認（改ざん・破損の検出）。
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
    throw new InstallerError('installer.downloadStatus', {
      status: response.status,
    });
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (
    Number.isFinite(contentLength) &&
    contentLength > 0 &&
    contentLength !== asset.size
  ) {
    await response.body.cancel().catch(() => {});
    throw new InstallerError('installer.sizeMismatch');
  }
  const hash = createHash('sha256');
  let received = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      if (received > asset.size || received > MAX_DOWNLOAD_BYTES) {
        callback(new InstallerError('installer.sizeExceeded'));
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
    throw new InstallerError('installer.checksum');
  }
}

// 【補足】OSS → GitHub の順にマニフェストと zip の取得を試み、最初に成功した方の結果を返す。
// 各試行の前に destination を削除し、失敗した試行のエラーは「OSS: …」「GitHub: …」の形で集める。
// 両方失敗したら AggregateError（複数のエラーをまとめる標準エラー型）を投げる（errorMessage() で整形される）。
// fetchImpl はテストでモックの fetch を差し込むための引数。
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
        new Error(
          `${labels[index]}: ${error instanceof Error ? error.message : liveText('en', 'installer.setupFailed')}`,
          { cause: error },
        ),
      );
    }
  }

  await fsp.rm(destination, { force: true });
  throw new AggregateError(
    errors,
    liveText('en', 'installer.downloadFailed', {
      details: errors.map((error) => error.message).join(' '),
    }),
  );
}

// 【補足】最新版をダウンロードして /Applications に安全に入れ替える。手順:
// 1. 一時ディレクトリに zip をダウンロード（進捗を onStatus で通知）。
// 2. ditto -x -k で展開し、展開したアプリを inspectApp() で検査。マニフェストのバージョン・プロトコル版と照合。
// 3. ditto で /Applications 内の隠し名（.Qwen Live Host.install-<uuid>.app）にコピーし、再度検査（ステージング）。
// 4. 既存アプリがあれば隠し名のバックアップへ rename し、ステージングを正式パスへ rename（同一ボリューム内で高速・原子的）。
// 5. 正式パスのアプリを再検査し、問題なければバックアップを削除。
// 失敗時（catch）: 新しく配置したアプリを削除し、バックアップを元に戻す（ロールバック）。
// finally: ステージングと一時ディレクトリを必ず片付ける。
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
      throw new InstallerError('installer.packageVersion');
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
      throw new InstallerError('installer.installedVersion');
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

// 【補足】macOS の open コマンドで Host アプリを起動する。
async function launchInstalledHost(): Promise<void> {
  await run('/usr/bin/open', [LIVE_HOST_APP_PATH]);
}

// 【補足】例外を、状態（LiveHostInstallStatus.message）に入れる表示用メッセージへ変換する。
// - InstallerError → liveMessage() でキーとパラメータをエンコード（表示側で翻訳される）
// - 2 件の AggregateError（downloadLiveHostRelease の OSS/GitHub 両失敗）→ 各ソースの原因をまとめたメッセージ
// - その他の Error → message をそのまま、何も無ければ汎用の失敗メッセージ
function errorMessage(error: unknown): string {
  if (error instanceof InstallerError)
    return liveMessage(error.messageKey, error.messageParams);
  if (error instanceof AggregateError && error.errors.length === 2) {
    const detail = (entry: unknown) => {
      const cause = entry instanceof Error ? (entry.cause ?? entry) : entry;
      return cause instanceof Error
        ? cause.message
        : liveText('en', 'installer.setupFailed');
    };
    return liveMessage('installer.sourcesFailed', {
      oss: detail(error.errors[0]),
      github: detail(error.errors[1]),
    });
  }
  if (error instanceof Error && error.message) return error.message;
  return liveMessage('installer.setupFailed');
}

// 【補足】Host アプリのインストール状態を管理するクラス。daemon.ts（HTTP の /live/setup 系）と init.ts から使われる。
// - status: 現在の状態。getStatus() は外から書き換えられないようコピー（スプレッド構文 `{ ...x }`）を返す。
// - operation: 実行中のインストール処理の Promise。並行して呼ばれても同じ処理を共有し、二重インストールを防ぐ
//   （シングルフライト的な排他）。
// macOS（darwin）以外では常に再試行不可のエラー状態を返す。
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

  getStatus(): LiveHostInstallStatus {
    return { ...this.status };
  }

  // 【補足】インストール済みアプリを検査して状態を更新する（インストールはしない）。
  // インストール中ならその完了を待って結果を返す。互換なら installed、未導入または非互換なら missing。
  async refresh(): Promise<LiveHostInstallStatus> {
    if (this.operation) return await this.operation;
    if (this.platform !== 'darwin') {
      return this.setError(liveMessage('installer.macOnly'), false);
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

  // 【補足】互換アプリが無ければ最新版をインストールし、起動まで行う。force=true なら検査を飛ばして必ず再インストール
  // （daemon.ts のコメントにあるとおり、壊れたインストールからの復旧用）。
  // 実行中の operation があればそれを返し、完了時（finally）に自分の operation だった場合のみ解除する。
  ensureInstalled(force = false): Promise<LiveHostInstallStatus> {
    if (this.operation) return this.operation;
    const operation = this.runInstall(force).finally(() => {
      if (this.operation === operation) this.operation = undefined;
    });
    this.operation = operation;
    return operation;
  }

  // 【補足】インストールはせず、既存のアプリを検査して起動だけ行う。未導入・プロトコル不一致はエラー状態（再試行可）。
  async launch(): Promise<LiveHostInstallStatus> {
    if (this.platform !== 'darwin') {
      return this.setError(liveMessage('installer.macOnly'), false);
    }
    if (this.operation) return await this.operation;
    try {
      const installed = await this.inspectInstalled();
      if (!installed)
        return this.setError(liveMessage('installer.notInstalled'), true);
      if (!isCompatibleInstalledHost(installed)) {
        return this.setError(
          liveMessage('installer.protocol', {
            installed: installed.protocolVersion,
            required: LIVE_HOST_PROTOCOL_VERSION,
          }),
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

  // 【補足】ensureInstalled() の本体。互換のインストール済みアプリがあればそれを使い、無ければ
  // installLatest() でインストール（途中の状態は onStatus コールバックで status に反映）。その後アプリを起動する。
  // `a ?? b` は a が null/undefined のときだけ b を評価する（ここでは互換アプリが無いときだけインストールが走る）。
  private async runInstall(force: boolean): Promise<LiveHostInstallStatus> {
    if (this.platform !== 'darwin') {
      return this.setError(liveMessage('installer.macOnly'), false);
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

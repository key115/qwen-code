/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Manifest fetching, file downloading, and SHA256 verification.
 *
 * Aligned with Go source:
 *   - cmd/update/common.go: FetchManifest(), VerifySHA256()
 *   - cmd/update/curlbash_updater.go: HttpDownload()
 */
// マニフェストの取得、ファイルのダウンロード、SHA256 の検証。
// 対応する Go の実装
// - cmd/update/common.go の FetchManifest() と VerifySHA256()。
// - cmd/update/curlbash_updater.go の HttpDownload()。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BRAND_FIXED_CLI_BIN, runLogger } from '@qwen-code/core';
import { valid as isValidSemver } from 'semver';

import type { ManifestJSON, ManifestFile } from './updateTypes.js';
import { withErrorContext } from './updateErrors.js';
import {
  MANIFEST_FETCH_TIMEOUT_MS,
  DOWNLOAD_TIMEOUT_MS,
  DOWNLOAD_STALL_TIMEOUT_MS,
  DOWNLOAD_MAX_RETRIES,
  LATEST_VERSION_FILENAME,
} from './updateTypes.js';

// 【補足】このファイルの役割: リリース配信元（CDN/OSS）とのやり取りをまとめる。
// - fetchManifest()/fetchVersionManifest(): manifest.json を取得する（qwen/releasePolicy.ts から）。
// - pickFile()/pickFileForPlatform(): OS・CPU・Windows のビルド番号から適切な実行ファイルを選ぶ。
// - downloadFile()/verifySHA256(): 成果物のダウンロードと改ざん検知
//   （nativeInstallationService.ts の withArtifact() から）。
// - CPU 機能の検出（AVX2 など）は、Bun の最適化版とベースライン版のどちらを選ぶかの判断に使う。
// ネットワークエラーには URL などの文脈を付け足し（annotateNetworkError）、原因を追いやすくする。

const USER_AGENT = `${BRAND_FIXED_CLI_BIN}-updater`;

// ---------------------------------------------------------------------------
// Custom errors
// ---------------------------------------------------------------------------
// 独自のエラー型

/**
 * Thrown when a download stalls (no data received within the stall timeout).
 */
// 停止判定の時間内にデータを受信できず、ダウンロードが止まった場合に投げる。
export class ErrDownloadStalled extends Error {
  constructor(url: string, stallSeconds: number) {
    super(
      `Download stalled: no data received for ${stallSeconds}s from ${url}`,
    );
    this.name = 'ErrDownloadStalled';
  }
}

// 【補足】マニフェスト取得の HTTP エラー。status を保持し、fetchVersionManifest() が 404 を
// 「指定したバージョンが存在しない」というエラーに置き換えるために使う。
class ManifestFetchError extends Error {
  constructor(
    readonly status: number,
    statusText: string,
    url: string,
  ) {
    super(`Manifest fetch failed: ${status} ${statusText} [url: ${url}]`);
    this.name = 'ManifestFetchError';
  }
}

const PROXY_ENV_NAMES = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
];

// 【補足】設定済みのプロキシ関連環境変数の「名前だけ」を列挙する（値には認証情報が含まれ得るため出さない）。
function proxyEnvSummary(): string {
  const set = PROXY_ENV_NAMES.filter((name) => process.env[name]);
  return set.length ? `proxy env: ${set.join(', ')}` : 'no proxy env set';
}

// Core's network-error-classifier holds a similar list; it is not exported.
// Core の network-error-classifier にも同様の一覧があるが、公開されていない。
const TLS_CERT_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Append URL / timeout context to bare fetch and socket errors so error
 * messages are self-contained. Certificate errors also record which proxy or CA
 * env vars are set (names only, never values) — matched on the errno code as
 * well as the message, because OpenSSL's numeric form ("error:0A000086") and
 * localized OS text carry no English keyword.
 */
// fetch やソケットのエラーだけでも状況が伝わるよう、URL と待ち時間を
// 補足する。証明書エラーではプロキシや CA の環境変数のうち設定済みのものを
// 名前だけ記録し、値は残さない。翻訳された OS のメッセージや OpenSSL の
// 数値表現（"error:0A000086"）には英語のキーワードがないため、
// メッセージと errno コードの両方で判定する。
export function annotateNetworkError(
  error: unknown,
  url: string,
  timeoutMs?: number,
): Error {
  const base = error instanceof Error ? error : new Error(String(error));
  if (base.message.includes(url)) return base;

  const parts = [`url: ${url}`];
  if (timeoutMs) parts.push(`timeout: ${timeoutMs}ms`);

  const code = (base as { code?: unknown }).code;
  const certCode =
    typeof code === 'string' &&
    (TLS_CERT_ERROR_CODES.has(code) || code.startsWith('ERR_CERT_'));
  if (
    certCode ||
    /certificate|self[- ]signed|unable to verify|error:0a[0-9a-f]{6}/i.test(
      base.message,
    )
  ) {
    parts.push(proxyEnvSummary());
  }

  return withErrorContext(base, parts.join(', '));
}

// ---------------------------------------------------------------------------
// HTTPS enforcement
// ---------------------------------------------------------------------------
// HTTPS の必須化

/**
 * Enforce that the URL uses HTTPS.
 * Throws for plain HTTP URLs, except localhost/127.0.0.1 for local dev.
 */
// URL が HTTPS を使用していることを確認する。
// ローカル開発の localhost/127.0.0.1 を除き、平文 HTTP の URL は例外にする。
// 【補足】http:// で始まる場合だけを拒否する単純な前方一致判定。https:// 以外の
// スキーム（file: など）はここでは拒否しない。また前方一致なので、
// "http://localhost.example.com" のようなホスト名も例外扱いで通ってしまう点に注意。
export function enforceHTTPS(url: string): void {
  const lower = url.toLowerCase();
  if (
    lower.startsWith('http://') &&
    !lower.startsWith('http://localhost') &&
    !lower.startsWith('http://127.0.0.1')
  ) {
    throw new Error(`HTTPS required: refusing plaintext URL ${url}`);
  }
}

// ---------------------------------------------------------------------------
// Retry helpers
// ---------------------------------------------------------------------------
// 再試行用の補助関数

/**
 * Determine whether an error is retryable (stall / network).
 * HTTP 4xx errors are NOT retryable.
 */
// 接続の停止やネットワークの問題など、再試行できるエラーかどうかを判定する。
// HTTP 4xx のエラーは再試行しない。
//
// 【補足】downloadFileOnce() の HTTP エラーは "Download failed: 503 ..." の形式で、
// 上のネットワーク系キーワードにも "http 4"/"status 4" にも一致しないため、4xx だけでなく
// 5xx も実際には再試行されない（最後の return false に落ちる）。再試行されるのは
// 受信停止（ErrDownloadStalled）と、メッセージにネットワーク系キーワードを含むエラーだけ。
export function isRetryableError(error: unknown): boolean {
  if (error instanceof ErrDownloadStalled) return true;
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    // Network errors are retryable
    // ネットワークエラーは再試行できる。
    if (
      msg.includes('fetch failed') ||
      msg.includes('network') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('etimedout') ||
      msg.includes('epipe') ||
      msg.includes('socket hang up')
    )
      return true;
    // HTTP 4xx are NOT retryable
    // HTTP 4xx は再試行しない。
    if (msg.includes('http 4') || msg.includes('status 4')) return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// OS / Arch mapping
// ---------------------------------------------------------------------------
// OS・アーキテクチャの対応付け

/**
 * Map Node.js `process.platform` to manifest OS values.
 */
// Node.js の `process.platform` をマニフェストの OS 値に変換する。
const OS_MAP: Record<string, string> = {
  darwin: 'darwin',
  linux: 'linux',
  win32: 'windows',
};

/**
 * Map Node.js `process.arch` to manifest arch values.
 * Also handles common aliases seen in Go-sourced manifests.
 */
// Node.js の `process.arch` をマニフェストのアーキテクチャ値に変換する。
// Go 由来のマニフェストでよく使われる別名にも対応する。
const ARCH_MAP: Record<string, string> = {
  arm64: 'arm64',
  x64: 'x64',
  // Aliases (Go / Rust conventions)
  // 別名（Go と Rust の慣例）
  aarch64: 'arm64',
  x86_64: 'x64',
  amd64: 'x64',
};

// Source of truth: scripts/build-config.json → windows.bunMinBuild
// A test in __tests__/manifest.test.ts asserts this stays in sync.
// 基準値は scripts/build-config.json の windows.bunMinBuild。
// __tests__/manifest.test.ts で一致を確認する。
// 【補足】17763 は Windows 10 1809 のビルド番号。これより古い x64 Windows では Bun 版が
// 動かないため、Node-SEA（Node.js の単一実行ファイル）版のレガシー成果物を選ぶ（needsNodeSEA()）。
// AVX2 の判定は PowerShell から Win32 API を呼ぶスクリプトで行い、3 秒でタイムアウトする。
const WINDOWS_BUN_MIN_BUILD = 17763;
const WINDOWS_AVX2_FEATURE_ID = 40;
const WINDOWS_AVX2_CHECK_TIMEOUT_MS = 3000;

const WINDOWS_AVX2_POWERSHELL_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $signature = '[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=false)] public static extern bool IsProcessorFeaturePresent(uint ProcessorFeature);'
  if (-not ('CliProcessorFeature.ProcessorFeature' -as [type])) {
    Add-Type -Namespace CliProcessorFeature -Name ProcessorFeature -MemberDefinition $signature -ErrorAction Stop
  }
  if ([CliProcessorFeature.ProcessorFeature]::IsProcessorFeaturePresent(${WINDOWS_AVX2_FEATURE_ID})) { 'true' } else { 'false' }
} catch {
  'unknown'
}
`.trim();

// 【補足】os.release() の "10.0.19045" のような文字列から 3 番目の数値（ビルド番号）を取り出す。
// 取り出せなければ null。
export function getWindowsBuildNumber(release = osRelease()): number | null {
  const parts = release.split('.');
  const build = Number(parts[2]);
  return Number.isFinite(build) && build > 0 ? build : null;
}

export function needsNodeSEA(
  platform: NodeJS.Platform | string = process.platform,
  windowsBuild: number | null = getWindowsBuildNumber(),
): boolean {
  if (platform !== 'win32') return false;
  return windowsBuild !== null && windowsBuild < WINDOWS_BUN_MIN_BUILD;
}

function isLegacyWindowsFile(file: ManifestFile): boolean {
  return file.variant === 'legacy' || file.runtime === 'node-sea';
}

// 【補足】マニフェストの min/max_windows_build と現在のビルド番号を比べる。Windows 以外の
// ファイルやビルド番号不明のときは常に true。enforceMaxBuild=false なら上限は無視する。
function isWindowsBuildCompatible(
  file: ManifestFile,
  windowsBuild: number | null,
  enforceMaxBuild = true,
): boolean {
  if (file.os.toLowerCase() !== 'windows' || windowsBuild === null) {
    return true;
  }
  if (
    typeof file.min_windows_build === 'number' &&
    windowsBuild < file.min_windows_build
  ) {
    return false;
  }
  if (
    enforceMaxBuild &&
    typeof file.max_windows_build === 'number' &&
    windowsBuild > file.max_windows_build
  ) {
    return false;
  }
  return true;
}

export function parseWindowsAvx2Support(output: string): boolean | null {
  const lastLine = output.trim().split(/\r?\n/).pop()?.trim().toLowerCase();
  if (lastLine === 'true') return true;
  if (lastLine === 'false') return false;
  return null;
}

// ---------------------------------------------------------------------------
// CPU feature detection
// ---------------------------------------------------------------------------
// CPU 機能の検出

// 【補足】Bun の x64 版が要求する CPU 機能フラグ（/proc/cpuinfo の flags 行の名前）。
// `as const` は配列を読み取り専用のタプル型にし、要素の型を string ではなく
// 'sse4_2' などのリテラル型として扱わせる（Java にはない TypeScript 固有の機能）。
export const BUN_BASELINE_X64_REQUIRED_CPU_FLAGS = [
  'sse4_2',
  'popcnt',
] as const;

export const BUN_OPTIMIZED_X64_REQUIRED_CPU_FLAGS = [
  ...BUN_BASELINE_X64_REQUIRED_CPU_FLAGS,
  'avx',
  'avx2',
  'bmi1',
  'bmi2',
  'fma',
] as const;

export function parseLinuxCpuFlags(cpuinfo: string): Set<string> {
  const match = cpuinfo.match(/^flags\s*:\s*(.*)$/im);
  if (!match) return new Set();
  return new Set(match[1].toLowerCase().trim().split(/\s+/).filter(Boolean));
}

function hasRequiredLinuxCpuFlags(
  cpuinfo: string,
  requiredFlags: readonly string[],
): boolean {
  const flags = parseLinuxCpuFlags(cpuinfo);
  return requiredFlags.every((flag) => flags.has(flag));
}

export function linuxCpuSupportsBunBaselineX64(cpuinfo: string): boolean {
  return hasRequiredLinuxCpuFlags(cpuinfo, BUN_BASELINE_X64_REQUIRED_CPU_FLAGS);
}

export function linuxCpuSupportsBunOptimizedX64(cpuinfo: string): boolean {
  return hasRequiredLinuxCpuFlags(
    cpuinfo,
    BUN_OPTIMIZED_X64_REQUIRED_CPU_FLAGS,
  );
}

/**
 * Check whether the current Linux x64 host satisfies Bun's optimized x64
 * profile. Bun documents this target as Haswell/Excavator-class; in practice
 * an AVX2-only gate is not sufficient because the optimized binary also uses
 * BMI/FMA instructions.
 */
// 現在の Linux x64 ホストが Bun の最適化版 x64
// プロファイルを満たすか確認する。Bun の文書上は Haswell/Excavator 世代相当。
// 最適化版は BMI/FMA 命令も使うので、
// AVX2 だけでは足りない。
//
// 【補足】結果はモジュール変数にキャッシュし、2 回目以降はファイルを読まない。
// Linux x64 以外は判定不要として true。/proc/cpuinfo を読めなければ安全側の false
// （ベースライン版を選ぶ）にする。
let _hasBunOptimizedX64Cpu: boolean | null = null;
export function hasBunOptimizedX64Cpu(): boolean {
  if (_hasBunOptimizedX64Cpu !== null) return _hasBunOptimizedX64Cpu;
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    _hasBunOptimizedX64Cpu = true;
    return true;
  }
  try {
    const cpuinfo = readFileSync('/proc/cpuinfo', 'utf-8');
    _hasBunOptimizedX64Cpu = linuxCpuSupportsBunOptimizedX64(cpuinfo);
  } catch {
    _hasBunOptimizedX64Cpu = false;
  }
  return _hasBunOptimizedX64Cpu;
}

/**
 * Check if the CPU supports AVX2 instructions by reading /proc/cpuinfo.
 * Binary selection uses hasBunOptimizedX64Cpu() instead; this probe stays
 * available for install diagnostics.
 */
// /proc/cpuinfo を読み、CPU の AVX2 命令対応を判定する。
// 実行ファイルの選択には hasBunOptimizedX64Cpu() を使う。
// この判定はインストールの診断用に残す。
let _hasAVX2: boolean | null = null;
export function hasAVX2(): boolean {
  if (_hasAVX2 !== null) return _hasAVX2;
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    _hasAVX2 = true;
    return true;
  }
  try {
    const cpuinfo = readFileSync('/proc/cpuinfo', 'utf-8');
    _hasAVX2 = hasRequiredLinuxCpuFlags(cpuinfo, ['avx2']);
  } catch {
    _hasAVX2 = true;
  }
  return _hasAVX2;
}

/**
 * Check Windows AVX2 runtime availability with the OS API.
 *
 * IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE = 40) accounts for
 * both CPU support and Windows enabling the required processor state.
 * Returns null when the OS API cannot be queried.
 */
// Windows で AVX2 を実行できるか OS の API で調べる。
// IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE = 40) は、CPU の対応と、
// 必要なプロセッサー状態を Windows が有効にしているかの両方を考慮する。
// OS の API に問い合わせられない場合は null を返す。
//
// 【補足】キャッシュは 3 状態: undefined = 未判定、null = 判定不能、true/false = 判定結果。
// powershell.exe → pwsh.exe の順に試し、起動できない（result.error）ものは飛ばす。
let _hasWindowsAVX2: boolean | null | undefined;
export function getWindowsAvx2Support(
  platform: NodeJS.Platform | string = process.platform,
): boolean | null {
  if (platform !== 'win32') return true;
  if (_hasWindowsAVX2 !== undefined) return _hasWindowsAVX2;

  for (const command of ['powershell.exe', 'pwsh.exe']) {
    const result = spawnSync(
      command,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        WINDOWS_AVX2_POWERSHELL_SCRIPT,
      ],
      {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: WINDOWS_AVX2_CHECK_TIMEOUT_MS,
        windowsHide: true,
      },
    );

    if (result.error) {
      continue;
    }

    const detected = parseWindowsAvx2Support(result.stdout);
    if (detected !== null) {
      _hasWindowsAVX2 = detected;
      return detected;
    }
  }

  _hasWindowsAVX2 = null;
  runLogger.debug('[Manifest] Unable to determine Windows AVX2 support');
  return null;
}

// ---------------------------------------------------------------------------
// Manifest fetching
// ---------------------------------------------------------------------------
// マニフェストの取得

/**
 * Fetch the latest release manifest.
 *
 * URL: `{baseURL}/channels/manifest.json`
 * Timeout: MANIFEST_FETCH_TIMEOUT_MS (20s)
 *
 * Aligned with Go `FetchManifest()`.
 */
// 最新版のリリースマニフェストを取得する。
// URL は `{baseURL}/channels/manifest.json`、
// 待ち時間は MANIFEST_FETCH_TIMEOUT_MS（20 秒）。
// Go の `FetchManifest()` と動作をそろえる。
export async function fetchManifest(baseURL: string): Promise<ManifestJSON> {
  const url = `${baseURL.replace(/\/$/, '')}/channels/manifest.json`;
  enforceHTTPS(url);
  return fetchManifestFromURL(url);
}

/**
 * Fetch a version-specific manifest (used for rollback).
 *
 * URL: `{baseURL}/channels/{version}/manifest.json`
 */
// 指定したバージョンのマニフェストを取得する。ロールバックに使う。
export async function fetchVersionManifest(
  baseURL: string,
  version: string,
): Promise<ManifestJSON> {
  const normalizedVersion = version.startsWith('v')
    ? version.slice(1)
    : version;
  if (!isValidSemver(normalizedVersion)) {
    throw new Error(`Invalid version: ${version}`);
  }

  const url = `${baseURL.replace(/\/$/, '')}/channels/${normalizedVersion}/manifest.json`;
  enforceHTTPS(url);
  let manifest: ManifestJSON;
  try {
    manifest = await fetchManifestFromURL(url);
  } catch (error) {
    if (error instanceof ManifestFetchError && error.status === 404) {
      throw new Error(`Requested version ${version} was not found`);
    }
    throw error;
  }
  if (manifest.latest !== normalizedVersion) {
    throw new Error(
      `Version manifest mismatch: requested ${normalizedVersion}, received ${manifest.latest}`,
    );
  }
  return manifest;
}

// 【補足】manifest.json を fetch する共通処理。AbortController で 20 秒のタイムアウトを
// かけ（時間切れで fetch が中断される）、finally でタイマーを必ず解除する。
// HTTP エラーは ManifestFetchError のまま投げ、それ以外のエラーには URL などの文脈を付ける。
// JSON の検証は latest と files の有無だけの最小限。
async function fetchManifestFromURL(url: string): Promise<ManifestJSON> {
  runLogger.debug(`[Manifest] Fetching: ${url}`);

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    MANIFEST_FETCH_TIMEOUT_MS,
  );

  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new ManifestFetchError(response.status, response.statusText, url);
    }

    const data: ManifestJSON = await response.json();

    // Basic validation
    // 基本的な検証
    if (!data.latest || !Array.isArray(data.files)) {
      throw new Error('Invalid manifest format: missing "latest" or "files"');
    }

    runLogger.debug(
      `[Manifest] Latest version: ${data.latest}, files: ${data.files.length}`,
    );
    return data;
  } catch (error) {
    if (error instanceof ManifestFetchError) throw error;
    throw annotateNetworkError(error, url, MANIFEST_FETCH_TIMEOUT_MS);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch the latest version string from channels/latest.txt.
 * Returns the trimmed version string (e.g. "0.2.5"), or null on any failure.
 * This is a lightweight check (~30 bytes) to avoid fetching the full manifest.
 */
// channels/latest.txt から最新版のバージョン文字列を取得する。
// 前後の空白を除いたバージョン文字列（例："0.2.5"）を返す。取得に失敗したら null を返す。
// マニフェスト全体を取らずに済む、約 30 バイトの軽量な確認。
export async function fetchLatestVersion(
  baseURL: string,
): Promise<string | null> {
  const url = `${baseURL.replace(/\/$/, '')}/channels/${LATEST_VERSION_FILENAME}`;
  try {
    enforceHTTPS(url);
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      MANIFEST_FETCH_TIMEOUT_MS,
    );
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const text = await response.text();
      return text.trim() || null;
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// File matching
// ---------------------------------------------------------------------------
// ファイルの照合

/**
 * Pick the manifest file entry matching the current OS and architecture.
 *
 * Returns null if no compatible binary is found.
 * Aligned with Go `ManifestJSON.Pick()`.
 */
// 現在の OS とアーキテクチャに合うマニフェストのファイル定義を選ぶ。
// 互換性のある実行ファイルがなければ null を返す。
// Go の `ManifestJSON.Pick()` と動作をそろえる。
export function pickFile(files: ManifestFile[]): ManifestFile | null {
  return pickFileForPlatform(files, process.platform, process.arch);
}

// 【補足】選択の手順:
// 1. platform/arch をマニフェスト表記（OS_MAP/ARCH_MAP）に変換する。未対応なら null。
// 2. Linux x64 で最適化版の CPU 要件を満たさなければ、x64-baseline 等のベースライン版を探す。
// 3. OS とアーキテクチャが一致する候補を集める（マニフェスト側の別名も ARCH_MAP で正規化）。
// 4. Windows なら、1809 より前の x64 は Node-SEA 版（見つからなければ null）、
//    それ以外はビルド番号の範囲に合う標準版を優先する。
// 5. 最後に一致候補の先頭を返す（なければ null）。
// windowsBuild と linuxHasBunOptimizedX64 は引数で差し替えられ、テストで環境を模擬できる。
export function pickFileForPlatform(
  files: ManifestFile[],
  platform: NodeJS.Platform | string,
  arch: NodeJS.Architecture | string,
  windowsBuild = platform === 'win32' ? getWindowsBuildNumber() : null,
  linuxHasBunOptimizedX64?: boolean | null,
): ManifestFile | null {
  const targetOS = OS_MAP[platform];
  const targetArch = ARCH_MAP[arch];

  if (!targetOS || !targetArch) {
    runLogger.debug(`[Manifest] Unsupported platform: ${platform}/${arch}`);
    return null;
  }

  const detectedLinuxHasBunOptimizedX64 =
    linuxHasBunOptimizedX64 !== undefined
      ? linuxHasBunOptimizedX64
      : targetOS === 'linux' &&
          platform === process.platform &&
          targetArch === ARCH_MAP[process.arch]
        ? hasBunOptimizedX64Cpu()
        : null;

  // On Linux x64 without the full Bun optimized x64 CPU profile, prefer the
  // baseline variant. AVX2 alone is not enough: Bun's optimized target can
  // execute BMI/FMA instructions before JS code starts.
  // Linux x64 で Bun の最適化版に必要な CPU 機能がそろっていなければ、
  // ベースライン版を優先する。最適化版は JS の実行前に BMI/FMA
  // 命令を使う場合があるため、AVX2 だけでは不十分。
  const needsBaseline =
    targetOS === 'linux' &&
    targetArch === 'x64' &&
    detectedLinuxHasBunOptimizedX64 === false;

  if (needsBaseline) {
    runLogger.debug(
      '[Manifest] CPU lacks Bun optimized x64 requirements, looking for baseline variant',
    );
    const baselineMatch = files.find((f) => {
      const fileOS = f.os.toLowerCase();
      const fileArch = f.arch.toLowerCase();
      return (
        fileOS === targetOS &&
        (fileArch === 'amd64-baseline' || fileArch === 'x64-baseline')
      );
    });
    if (baselineMatch) {
      return baselineMatch;
    }
    runLogger.debug(
      '[Manifest] No baseline variant in manifest, falling back to standard',
    );
  }

  const matches = files.filter((f) => {
    const fileOS = f.os.toLowerCase();
    const fileArch = (ARCH_MAP[f.arch.toLowerCase()] ?? f.arch).toLowerCase();
    return fileOS === targetOS && fileArch === targetArch;
  });

  if (targetOS === 'windows') {
    // Bun 1.4+ Windows x64 releases use the baseline-compatible runtime for
    // both standard and baseline targets. The legacy Node-SEA variant is only
    // needed on pre-1809 x64 Windows, where Bun's static ConPTY imports cannot
    // be loaded. AVX2 is a diagnostic dimension, not a selector.
    // Bun 1.4 以降の Windows x64 リリースでは、標準版もベースライン版も
    // ベースライン互換のランタイムを使う。旧 Node-SEA 版が必要なのは、
    // Bun の静的な ConPTY インポートを読み込めない 1809 より前の x64
    // Windows だけ。AVX2 は診断には使うが選択条件ではない。
    const legacyApplies = targetArch === 'x64';
    const needsLegacyForBuild =
      legacyApplies &&
      platform === 'win32' &&
      windowsBuild !== null &&
      windowsBuild < WINDOWS_BUN_MIN_BUILD;
    const needsLegacy = legacyApplies && needsNodeSEA(platform, windowsBuild);
    const compatible = matches.filter((f) =>
      isWindowsBuildCompatible(f, windowsBuild),
    );

    if (needsLegacy) {
      const legacy = matches
        .filter(isLegacyWindowsFile)
        .find((f) =>
          isWindowsBuildCompatible(f, windowsBuild, needsLegacyForBuild),
        );
      if (legacy) {
        return legacy;
      }
      runLogger.debug(
        `[Manifest] No legacy binary for windows/${targetArch} build ${windowsBuild ?? 'unknown'}`,
      );
      return null;
    }

    const standard =
      compatible.find((f) => !isLegacyWindowsFile(f)) ?? compatible[0];
    if (standard) {
      return standard;
    }
  }

  const match = matches[0] ?? null;

  if (!match) {
    runLogger.debug(
      `[Manifest] No binary for ${targetOS}/${targetArch} in manifest`,
    );
  }

  return match;
}

// ---------------------------------------------------------------------------
// SHA256 verification
// ---------------------------------------------------------------------------
// SHA256 の検証

/**
 * Verify a file's SHA256 hash against an expected hex digest.
 *
 * Uses streaming hash to handle large files without loading into memory.
 * Throws on mismatch.
 *
 * Aligned with Go `VerifySHA256()`.
 */
// ファイルの SHA256 ハッシュを、期待する 16 進数のダイジェストと照合する。
// 大きなファイルもメモリーに一括で読み込まずに処理できるよう、ストリームでハッシュを計算する。
// 一致しない場合は例外を投げる。
// Go の `VerifySHA256()` と動作をそろえる。
//
// 【補足】ストリームの 'data' / 'end' / 'error' イベントを Promise に包んで await する
// （コールバック形式の API を async/await で扱う定番の書き方）。比較は大文字小文字を区別しない。
export async function verifySHA256(
  filePath: string,
  expected: string,
): Promise<void> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);

  await new Promise<void>((resolve, reject) => {
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });

  const actual = hash.digest('hex');

  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`SHA256 mismatch: expected ${expected}, got ${actual}`);
  }

  runLogger.debug(`[Manifest] SHA256 verified: ${actual.slice(0, 12)}...`);
}

// ---------------------------------------------------------------------------
// File download (single attempt with stall detection)
// ---------------------------------------------------------------------------
// ファイルのダウンロード（停止を検出する単発試行）

/**
 * Perform a single download attempt with stall detection.
 *
 * - Overall timeout: DOWNLOAD_TIMEOUT_MS (5 minutes) as a safety net.
 * - Stall timeout: DOWNLOAD_STALL_TIMEOUT_MS (60s) — if no data arrives
 *   within this window the download is aborted with ErrDownloadStalled.
 */
// 受信の停止を検出しながら 1 回のダウンロードを試みる。
// - ダウンロード全体の待ち時間は DOWNLOAD_TIMEOUT_MS（5 分）を上限とする。
// - 停止の判定は DOWNLOAD_STALL_TIMEOUT_MS（60 秒）。
// この間にデータが届かなければ、ErrDownloadStalled でダウンロードを中止する。
//
// 【補足】3 種類のタイマーを使う:
// - authTimer: assertAllowed が渡された場合、250ms ごとに権限を確認し、失敗したら中断する。
// - overallTimeout: 全体で 5 分を超えたら AbortController で fetch を中断する。
// - stallCheckInterval: 5 秒ごとに最終受信時刻を確認し、60 秒届かなければ中断して
//   ErrDownloadStalled で Promise を拒否する。
// privateUrl のときは redirect: 'error' でリダイレクトを禁止する（別のホストへ誘導されないように）。
// どの経路で終わっても finally の clearTimers() でタイマーを解除する。
async function downloadFileOnce(
  url: string,
  destPath: string,
  privateUrl = false,
  assertAllowed?: () => void,
): Promise<void> {
  const controller = new AbortController();

  const authTimer = assertAllowed
    ? setInterval(() => {
        try {
          assertAllowed();
        } catch {
          controller.abort();
        }
      }, 250)
    : undefined;

  // --- Overall safety-net timeout ---
  // --- 処理全体のタイムアウト ---
  const overallTimeout = setTimeout(
    () => controller.abort(),
    DOWNLOAD_TIMEOUT_MS,
  );

  // --- Stall detection state ---
  // --- 受信停止の検出状態 ---
  let lastDataTime = Date.now();
  let bytesReceived = 0;
  let stallCheckInterval: ReturnType<typeof setInterval> | undefined;
  let stallRejector: ((err: ErrDownloadStalled) => void) | undefined;

  const startStallCheck = (): void => {
    stallCheckInterval = setInterval(() => {
      const elapsed = Date.now() - lastDataTime;
      if (elapsed > DOWNLOAD_STALL_TIMEOUT_MS) {
        const err = new ErrDownloadStalled(
          url,
          DOWNLOAD_STALL_TIMEOUT_MS / 1000,
        );
        controller.abort();
        if (stallRejector) {
          stallRejector(err);
        }
      }
    }, 5000);
  };

  const clearTimers = (): void => {
    clearTimeout(overallTimeout);
    clearInterval(authTimer);
    if (stallCheckInterval) {
      clearInterval(stallCheckInterval);
    }
  };

  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: privateUrl ? 'error' : 'follow',
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(
        `Download failed: ${response.status} ${response.statusText}`,
      );
    }

    if (!response.body) {
      throw new Error('Download failed: empty response body');
    }

    // Wrap the response body in a transform that tracks bytes & resets the
    // stall timer on every chunk.
    // 応答本体を変換ストリームで包み、バイト数を記録してチャンクごとに
    // 停止検出タイマーをリセットする。
    const reader = response.body.getReader();

    const trackedStream = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        const { done, value } = await reader.read();
        if (done) {
          streamController.close();
          return;
        }
        bytesReceived += value.byteLength;
        lastDataTime = Date.now();
        runLogger.debug(
          `[Manifest] Download heartbeat: ${bytesReceived} bytes received`,
        );
        streamController.enqueue(value);
      },
      cancel() {
        void reader.cancel();
      },
    });

    // Start the stall check before we begin piping
    // パイプに接続する前に停止判定を開始する。
    startStallCheck();

    // Race: pipeline vs stall rejection
    // パイプラインの完了と、停止検出による拒否の先着を待つ。
    const fileStream = createWriteStream(destPath);
    const nodeStream = Readable.fromWeb(
      trackedStream as import('stream/web').ReadableStream,
    );

    await new Promise<void>((resolve, reject) => {
      // Stall detection feeds into this rejector
      // 停止を検出したら、この関数で Promise を拒否する。
      stallRejector = reject;

      pipeline(nodeStream, fileStream).then(resolve).catch(reject);
    });

    runLogger.debug(
      `[Manifest] Download complete: ${destPath} (${bytesReceived} bytes)`,
    );
  } finally {
    clearTimers();
  }
}

// ---------------------------------------------------------------------------
// File download (public, with retry logic)
// ---------------------------------------------------------------------------
// ファイルのダウンロード（再試行付きの公開関数）

/**
 * Download a file from URL to a local path.
 *
 * Features:
 * - HTTPS enforcement (except localhost / 127.0.0.1)
 * - Stall detection: aborts if no data received for 60 s
 * - Overall timeout: 5 minutes safety net
 * - Retry: up to DOWNLOAD_MAX_RETRIES attempts for retryable errors
 *
 * Aligned with Go `HttpDownload()`.
 */
// URL からローカルのパスへファイルをダウンロードする。
// 主な機能
// - localhost と 127.0.0.1 以外では HTTPS を要求する。
// - 60 秒間データが届かなければ、停止とみなして中止する。
// - 安全のため全体の待ち時間を 5 分に制限する。
// - 再試行可能なエラーは DOWNLOAD_MAX_RETRIES 回まで試行する。
// Go の `HttpDownload()` と動作をそろえる。
//
// 【補足】再試行の間隔は attempt * 1 秒（1 秒、2 秒…）。privateUrl のときは再試行せず、
// URL を含まない汎用メッセージのエラーにする（非公開 URL をエラー文やログに残さないため）。
// 呼び出し元: nativeInstallationService.ts の withArtifact()。
export async function downloadFile(
  url: string,
  destPath: string,
  options?: { privateUrl?: boolean; assertAllowed?: () => void },
): Promise<void> {
  enforceHTTPS(url);

  runLogger.debug(
    `[Manifest] Downloading: ${options?.privateUrl ? '[candidate]' : url} -> ${destPath}`,
  );

  let lastError: unknown;

  for (let attempt = 1; attempt <= DOWNLOAD_MAX_RETRIES; attempt++) {
    try {
      options?.assertAllowed?.();
      await downloadFileOnce(
        url,
        destPath,
        options?.privateUrl,
        options?.assertAllowed,
      );
      return; // success （成功したので終了する）
    } catch (error) {
      if (options?.privateUrl)
        throw new Error('Candidate archive download failed');
      lastError = error;

      if (attempt < DOWNLOAD_MAX_RETRIES && isRetryableError(error)) {
        runLogger.debug(
          `[Manifest] Download attempt ${attempt}/${DOWNLOAD_MAX_RETRIES} failed ` +
            `(${error instanceof Error ? error.message : String(error)}), retrying...`,
        );
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        continue;
      }

      // Non-retryable or final attempt — propagate
      // 再試行できない場合や最終試行では、エラーを呼び出し元に渡す。
      break;
    }
  }

  throw annotateNetworkError(lastError, url, DOWNLOAD_TIMEOUT_MS);
}

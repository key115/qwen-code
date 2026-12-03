#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スタンドアロン版インストーラーのリリース成果物（各プラットフォーム向け
// アーカイブ + SHA256SUMS）が揃っていて、ハッシュが一致することを検証する CLI。
// - --dir: ローカルの dist/standalone ディレクトリを検証（余分なファイルや欠落も検出）
// - --base-url: 公開済みのリリース URL から SHA256SUMS と各アーカイブをダウンロードしてハッシュを検証
// - --list-release-asset-paths: 検証後、アップロード対象のファイルパスを 1 行ずつ出力
// 呼び出し元: package.json の `verify:installation-release`、.github/workflows/sync-release-to-oss.yml
// （OSS へのアップロード前後の検証）。テストは scripts/tests/install-script.test.js。
// --base-url は外部から与えられる URL なので、https 限定・プライベートネットワーク禁止・リダイレクト禁止
// といった SSRF（サーバー側リクエスト偽造）対策をしている。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { RELEASE_TARGETS } from './build-standalone-release.js';
import { standaloneArchiveName } from './create-standalone-package.js';
import {
  fail,
  isMainModule,
  parseArgs,
  parseSha256Sums,
  sha256File,
} from './release-script-utils.js';

// 【補足】ESM には CommonJS の __filename / __dirname が無いので、import.meta.url から自前で作る定石。
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// 【補足】期待するアーカイブ名の一覧。'node' ランタイム版が通常リリース、'bun' 版は OpenTUI プレビュー
// （--include-opentui-preview 指定時のみ期待する）。
const EXPECTED_STANDALONE_ARCHIVE_NAMES =
  standaloneArchiveNamesFromReleaseTargets('node');
const OPENTUI_PREVIEW_ARCHIVE_NAMES =
  standaloneArchiveNamesFromReleaseTargets('bun');
// Release artifacts that the installer chain expects in a GitHub Release.
// Hosted installer scripts are served from a separate endpoint and are
// intentionally not part of this set; they have their own staging path in
// `package:hosted-installation`.
//
// 日本語
// インストーラーの連鎖処理が GitHub Release 内に存在すると想定しているリリース成果物。
// ホスト型のインストーラースクリプトは別のエンドポイントから配信されるので、意図的にこの集合には
// 含めていない。それらは `package:hosted-installation` に独自のステージング経路を持つ。
const EXPECTED_RELEASE_ASSET_NAMES = [
  ...EXPECTED_STANDALONE_ARCHIVE_NAMES,
  'SHA256SUMS',
];
// 【補足】リモート取得 1 件あたりのタイムアウト（30 秒）。`30_000` の `_` は数値の桁区切り（Java と同じ書き方）。
const REMOTE_FETCH_TIMEOUT_MS = 30_000;

// Mirrors `build-standalone-release.js`'s archive-name derivation via the
// shared standaloneArchiveName() helper. Release targets and flavors must stay
// aligned across the two scripts: any new platform/extension or preview flavor
// landing there has to be reflected here before a new target ships, otherwise
// the verify and the build will disagree on expected filenames.
//
// 日本語
// `build-standalone-release.js` のアーカイブ名の導出を、共有ヘルパー standaloneArchiveName() を介して
// そのままなぞる。リリース対象とフレーバーは 2 つのスクリプト間で揃えておく必要がある。あちらに
// 新しいプラットフォーム/拡張子やプレビューのフレーバーが加わったら、新しいターゲットを出荷する前に
// ここにも反映しなければならない。さもないと、検証とビルドで期待するファイル名が食い違ってしまう。
function standaloneArchiveNamesFromReleaseTargets(runtime) {
  return RELEASE_TARGETS.map(({ qwenTarget }) =>
    standaloneArchiveName(qwenTarget, runtime),
  );
}

function standaloneArchiveNames({ includeOpentuiPreview = false } = {}) {
  return includeOpentuiPreview
    ? [...EXPECTED_STANDALONE_ARCHIVE_NAMES, ...OPENTUI_PREVIEW_ARCHIVE_NAMES]
    : EXPECTED_STANDALONE_ARCHIVE_NAMES;
}

// 【補足】parseArgs()（release-script-utils.js）に渡す引数定義。type: 'value' は値を取るオプション、
// 'flag' は真偽値のスイッチ。
const ARG_DEFS = {
  '--dir': { key: 'dir', type: 'value' },
  '--base-url': { key: 'baseUrl', type: 'value' },
  '--include-opentui-preview': {
    key: 'includeOpentuiPreview',
    type: 'flag',
  },
  '--list-release-asset-paths': {
    key: 'listReleaseAssetPaths',
    type: 'flag',
  },
};

if (isMainModule(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

// 【補足】引数に応じて 3 つのモード（一覧出力 / リモート検証 / ローカル検証）のどれか 1 つを実行する。
async function main() {
  const args = parseArgs(process.argv.slice(2), ARG_DEFS);
  if (args.help) {
    printUsage();
    return;
  }
  if (args.dir && args.baseUrl) {
    fail('Pass --dir or --base-url, not both.');
  }
  if (args.listReleaseAssetPaths && args.baseUrl) {
    fail('Pass --list-release-asset-paths with --dir, not --base-url.');
  }
  const archiveNames = standaloneArchiveNames(args);
  if (args.listReleaseAssetPaths) {
    const dir = path.resolve(
      args.dir || path.join(rootDir, 'dist', 'standalone'),
    );
    await verifyReleaseDirectory(dir, { silent: true, archiveNames });
    for (const assetPath of releaseAssetPaths(dir, archiveNames)) {
      console.log(assetPath);
    }
    return;
  }
  if (args.baseUrl) {
    await verifyReleaseBaseUrl(args.baseUrl, { archiveNames });
    return;
  }
  await verifyReleaseDirectory(
    path.resolve(args.dir || path.join(rootDir, 'dist', 'standalone')),
    { archiveNames },
  );
}

function printUsage() {
  console.log(`Usage: npm run verify:installation-release -- [options]

Verifies that an installation release directory contains the expected standalone
archives with matching SHA256SUMS entries. For a release URL, downloads
SHA256SUMS and the expected archives, then verifies each archive hash.

Options:
  --dir PATH         Verify a local release directory. Defaults to dist/standalone.
  --base-url URL     Verify a remote release URL (e.g. a GitHub release download
                     prefix). Cannot be combined with --dir.
  --include-opentui-preview
                     Also expect the bun/OpenTUI preview archives
                     (qwen-code-*-opentui-preview.*) in the release.
  --list-release-asset-paths
                     Verify --dir, then print explicit asset paths for upload.
  -h, --help         Show this help message.
`);
}

// 【補足】ローカルのリリースディレクトリを検証する手順:
// 1. SHA256SUMS を読み、期待するアーカイブ名とエントリが過不足なく一致するか確認
// 2. ディレクトリ内に想定外のファイルが無いか確認（誤って余計なものをアップロードしないため）
// 3. 各アーカイブが通常ファイルとして存在し（シンボリックリンク不可）、SHA-256 が一致するか確認
// 問題があれば fail() で例外を投げる。
async function verifyReleaseDirectory(dir, options = {}) {
  const { silent = false, archiveNames = EXPECTED_STANDALONE_ARCHIVE_NAMES } =
    options;
  const assetNames = [...archiveNames, 'SHA256SUMS'];
  const checksums = readReleaseChecksums(dir);
  assertExpectedChecksumEntries(checksums, archiveNames);

  const unexpected = fs
    .readdirSync(dir)
    .filter((fileName) => !assetNames.includes(fileName))
    .sort();
  if (unexpected.length > 0) {
    fail(`Unexpected file(s) in release directory: ${unexpected.join(', ')}`);
  }

  for (const assetName of archiveNames) {
    const assetPath = path.join(dir, assetName);
    if (!fs.existsSync(assetPath)) {
      fail(`Missing release asset: ${assetName}`);
    }
    if (!fs.lstatSync(assetPath).isFile()) {
      fail(`Release asset is not a regular file: ${assetName}`);
    }
    const actual = await sha256File(assetPath);
    const expected = checksums.get(assetName);
    if (actual !== expected) {
      fail(
        `Checksum mismatch for ${assetName}: expected ${expected}, got ${actual}`,
      );
    }
  }

  if (!silent) {
    console.log(
      `Verified ${assetNames.length} installation release assets in ${dir}`,
    );
  }
}

// 【補足】公開済みのリリース URL を検証する。SHA256SUMS をダウンロードしてエントリを確認し、
// 各アーカイブをダウンロードしながらハッシュを計算して照合する。
// fetchImpl はテストで fetch を差し替えるための注入ポイント。ログ用の URL は認証情報やクエリを伏せる。
async function verifyReleaseBaseUrl(baseUrl, options = {}) {
  const {
    fetchImpl = fetch,
    archiveNames = EXPECTED_STANDALONE_ARCHIVE_NAMES,
  } = options;
  const normalizedBaseUrl = normalizeHttpsBaseUrl(baseUrl);
  const displayBaseUrl = redactUrlForLog(normalizedBaseUrl);
  const checksumUrl = new URL('SHA256SUMS', normalizedBaseUrl).toString();
  const checksums = parseSha256Sums(await fetchText(checksumUrl, fetchImpl));
  assertExpectedChecksumEntries(checksums, archiveNames);

  await assertRemoteAssetChecksums(
    normalizedBaseUrl,
    checksums,
    archiveNames,
    fetchImpl,
  );

  console.log(
    `Verified ${archiveNames.length + 1} installation release assets at ${displayBaseUrl}`,
  );
}

function readReleaseChecksums(dir) {
  const checksumPath = path.join(dir, 'SHA256SUMS');
  if (!fs.existsSync(checksumPath)) {
    fail(`SHA256SUMS was not found at ${checksumPath}`);
  }
  if (!fs.lstatSync(checksumPath).isFile()) {
    fail('SHA256SUMS is not a regular file');
  }

  return parseSha256Sums(fs.readFileSync(checksumPath, 'utf8'));
}

// 【補足】SHA256SUMS のエントリが、期待するアーカイブ名と「過不足なく」一致することを確認する。
function assertExpectedChecksumEntries(
  checksums,
  expectedArchives = EXPECTED_STANDALONE_ARCHIVE_NAMES,
) {
  const expected = new Set(expectedArchives);
  const missing = expectedArchives.filter(
    (assetName) => !checksums.has(assetName),
  );
  const extra = Array.from(checksums.keys()).filter(
    (assetName) => !expected.has(assetName),
  );

  if (missing.length > 0) {
    fail(`Missing release asset checksum: ${missing.join(', ')}`);
  }
  if (extra.length > 0) {
    fail(`Unexpected release asset checksum: ${extra.join(', ')}`);
  }
}

function releaseAssetPaths(
  dir,
  archiveNames = EXPECTED_STANDALONE_ARCHIVE_NAMES,
) {
  return [...archiveNames, 'SHA256SUMS'].map((assetName) =>
    path.join(dir, assetName),
  );
}

// 【補足】各リモートアーカイブのハッシュを検証する。1 件失敗しても止めずに全件の失敗理由を集め、
// 最後にまとめて報告する。全件失敗の場合は「--base-url 自体が間違っている」可能性が高いので、
// 個別の理由ではなくその旨を示すメッセージにする。
async function assertRemoteAssetChecksums(
  normalizedBaseUrl,
  checksums,
  archiveNames = EXPECTED_STANDALONE_ARCHIVE_NAMES,
  fetchImpl,
) {
  const failures = [];
  for (const assetName of archiveNames) {
    try {
      const assetUrl = new URL(assetName, normalizedBaseUrl).toString();
      const actual = await fetchSha256(assetUrl, fetchImpl);
      const expected = checksums.get(assetName);
      if (actual !== expected) {
        fail(
          `Checksum mismatch for ${assetName}: expected ${expected}, got ${actual}`,
        );
      }
    } catch (reason) {
      failures.push({
        assetName,
        reason: formatErrorReason(reason),
      });
    }
  }

  if (failures.length === 0) {
    return;
  }
  if (failures.length === archiveNames.length) {
    const displayBaseUrl = redactUrlForLog(normalizedBaseUrl);
    fail(
      `All ${failures.length} release asset URLs are unavailable; check --base-url: ${displayBaseUrl}`,
    );
  }
  fail(
    `Unavailable or invalid release asset(s): ${failures
      .map(({ assetName, reason }) => `${assetName} (${reason})`)
      .join('; ')}`,
  );
}

// 【補足】URL のレスポンス本文をストリームのまま SHA-256 ハッシュに流し込み、16 進文字列で返す。
// 大きなアーカイブを全部メモリに載せないためにストリーム処理（pipeline）を使う。
// Readable.fromWeb は fetch の Web ストリームを Node.js のストリームに変換する。
async function fetchSha256(url, fetchImpl) {
  const displayUrl = redactUrlForLog(url);
  const response = await fetchWithTimeout(fetchImpl, url);
  assertNotRedirectResponse(response, displayUrl);
  if (!response.ok) {
    fail(
      `Failed to download ${displayUrl}: ${response.status} ${response.statusText}`,
    );
  }
  if (!response.body) {
    fail(`Downloaded response has no body: ${displayUrl}`);
  }

  const hash = crypto.createHash('sha256');
  await pipeline(Readable.fromWeb(response.body), hash);
  return hash.digest('hex');
}

// 【補足】fail() のメッセージ先頭の "ERROR: " を取り除き、まとめ表示用の短い理由にする。
function formatErrorReason(reason) {
  if (reason instanceof Error) {
    return reason.message.replace(/^ERROR:\s*/, '');
  }
  return String(reason);
}

async function fetchText(url, fetchImpl) {
  const displayUrl = redactUrlForLog(url);
  const response = await fetchWithTimeout(fetchImpl, url);
  assertNotRedirectResponse(response, displayUrl);
  if (!response.ok) {
    fail(
      `Failed to download ${displayUrl}: ${response.status} ${response.statusText}`,
    );
  }
  return response.text();
}

// 【補足】タイムアウト付きの fetch。redirect: 'manual' でリダイレクトを自動追従しない
// （検証済みの https 公開ホストから、プライベートネットワーク等へ誘導されるのを防ぐため）。
// AbortSignal.timeout() は指定時間後に自動で中断する中断シグナル（AbortSignal）を作る。
function fetchWithTimeout(fetchImpl, url, options = {}) {
  return fetchImpl(url, {
    ...options,
    redirect: 'manual',
    signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS),
  });
}

function assertNotRedirectResponse(response, displayUrl) {
  if (response.status >= 300 && response.status < 400) {
    fail(`Redirect responses are not allowed: ${displayUrl}`);
  }
}

// 【補足】--base-url を検証・正規化する: 有効な URL か、https か、プライベート/予約済みホストでないかを確認し、
// URL 内の認証情報（user:pass@）を除去し、末尾を "/" にそろえる（new URL(相対名, base) で正しく連結するため。
// 末尾 "/" が無いと最後のパス要素が置き換えられてしまう）。
function normalizeHttpsBaseUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    fail(`--base-url must be a valid URL: ${redactUrlForLog(baseUrl)}`);
  }
  const displayBaseUrl = redactUrlForLog(parsed.toString());
  if (parsed.protocol !== 'https:') {
    fail(`--base-url must use https: ${displayBaseUrl}`);
  }
  if (isPrivateOrReservedHost(parsed.hostname)) {
    fail(`--base-url must not target a private network: ${displayBaseUrl}`);
  }
  parsed.username = '';
  parsed.password = '';
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname = `${parsed.pathname}/`;
  }
  return parsed.toString();
}

// 【補足】ログに出す URL から認証情報・クエリ文字列・フラグメント（トークンが含まれ得る部分）を取り除く。
// URL として解析できない場合、秘密が含まれていそうな文字（@ ? #）があれば丸ごと伏せる。
function redactUrlForLog(url) {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const value = String(url);
    return value.includes('@') || value.includes('?') || value.includes('#')
      ? '<redacted URL>'
      : value;
  }
}

// 【補足】ホスト名がプライベート/予約済み（localhost、ループバック、RFC1918、リンクローカル等）なら true。
// SSRF 対策として、IPv4 を IPv6 に埋め込んだ表記（::ffff:127.0.0.1 や ::7f00:1 など）による
// すり抜けも IPv4 に戻して判定する。ドメイン名（コロンもドットの数値形式でもないもの）は DNS 解決せずに許可する。
function isPrivateOrReservedHost(hostname) {
  const normalized = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!normalized) {
    return true;
  }
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    return true;
  }

  const mappedIpv4 = ipv4FromMappedIpv6(normalized);
  if (mappedIpv4) {
    return isPrivateOrReservedIpv4(mappedIpv4);
  }

  if (parseIpv4Octets(normalized)) {
    return isPrivateOrReservedIpv4(normalized);
  }

  if (!normalized.includes(':')) {
    return false;
  }

  // IPv4-compatible IPv6 (deprecated RFC 4291 §2.5.5.1): ::x.x.x.x or ::HHHH:HHHH
  // IPv4 互換 IPv6（RFC 4291 §2.5.5.1 で非推奨）: ::x.x.x.x または ::HHHH:HHHH 形式
  const compatIpv4 = ipv4FromCompatibleIpv6(normalized);
  if (compatIpv4) {
    return isPrivateOrReservedIpv4(compatIpv4);
  }

  return isPrivateOrReservedIpv6(normalized);
}

// 【補足】"a.b.c.d" 形式なら 4 つの数値の配列、そうでなければ null を返す。
function parseIpv4Octets(value) {
  const parts = value.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d+$/.test(part))) {
    return null;
  }

  const octets = parts.map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) {
    return null;
  }
  return octets;
}

// 【補足】IPv4 のプライベート/予約済み範囲の判定。0/8（このネットワーク）、10/8・172.16/12・192.168/16（プライベート）、
// 127/8（ループバック）、100.64/10（キャリアグレード NAT）、169.254/16（リンクローカル。クラウドのメタデータ API を含む）、
// 192.0.0/24・192.0.2/24・198.51.100/24・203.0.113/24（予約・文書用）、198.18/15（ベンチマーク用）、224 以上（マルチキャスト等）。
function isPrivateOrReservedIpv4(value) {
  const octets = parseIpv4Octets(value);
  if (!octets) {
    return false;
  }

  const [first, second, third] = octets;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 0 && third === 0) ||
    (first === 192 && second === 0 && third === 2) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113) ||
    first >= 224
  );
}

// 【補足】IPv4 射影 IPv6（::ffff:a.b.c.d）から IPv4 部分を取り出す。該当しなければ null。
function ipv4FromMappedIpv6(value) {
  const match = value.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(.+)$/i);
  if (!match) {
    return null;
  }

  const suffix = match[1];
  if (parseIpv4Octets(suffix)) {
    return suffix;
  }

  // Node.js normalizes IPv4-mapped IPv6 to hex form. Handle both 2-part
  // (::ffff:7f00:1) and 3-part (::ffff:0:7f00:1) representations.
  // 日本語: Node.js は IPv4 射影 IPv6 を 16 進表記に正規化する。2 要素（::ffff:7f00:1）と
  // 3 要素（::ffff:0:7f00:1）の両方の表記を扱う。
  const hexParts = suffix.split(':');
  if (
    (hexParts.length !== 2 && hexParts.length !== 3) ||
    !hexParts.every((part) => /^[0-9a-f]{1,4}$/i.test(part))
  ) {
    return null;
  }

  // For 3 parts like "0:7f00:1", skip the leading zero segment.
  // "0:7f00:1" のような 3 要素の場合は、先頭のゼロのセグメントを読み飛ばす。
  const relevantParts =
    hexParts.length === 3
      ? hexParts[0] === '0'
        ? hexParts.slice(-2)
        : null
      : hexParts;
  if (!relevantParts) {
    return null;
  }
  // 【補足】16 ビット × 2 を 8 ビット × 4 に分解して IPv4 の文字列にする（例: 7f00:1 → 127.0.0.1）。
  const high = Number.parseInt(relevantParts[0], 16);
  const low = Number.parseInt(relevantParts[1], 16);
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

// Detect IPv4-compatible IPv6 addresses (::x.x.x.x or ::HHHH:HHHH form).
// These are deprecated (RFC 4291) but Node.js URL parser still accepts them.
// 日本語: IPv4 互換 IPv6 アドレス（::x.x.x.x または ::HHHH:HHHH 形式）を検出する。
// これらは非推奨（RFC 4291）だが、Node.js の URL パーサーは今でも受け付ける。
function ipv4FromCompatibleIpv6(value) {
  // Must start with :: but NOT ::ffff: (already handled by ipv4FromMappedIpv6)
  // :: で始まる必要があるが、::ffff: は除く（ipv4FromMappedIpv6 で処理済み）
  if (!value.startsWith('::') || /^::ffff:/i.test(value)) {
    return null;
  }
  const suffix = value.slice(2);
  if (!suffix || suffix.startsWith(':')) {
    return null;
  }

  // Dotted-quad form: ::169.254.169.254
  // ドット区切り 4 つ組の形式: ::169.254.169.254
  if (parseIpv4Octets(suffix)) {
    return suffix;
  }

  // Hex form: ::a9fe:a9fe (two hex groups encoding 4 IPv4 octets)
  // 16 進形式: ::a9fe:a9fe（2 つの 16 進グループで IPv4 の 4 オクテットを表す）
  const hexParts = suffix.split(':');
  if (
    hexParts.length !== 2 ||
    !hexParts.every((part) => /^[0-9a-f]{1,4}$/i.test(part))
  ) {
    return null;
  }
  const high = Number.parseInt(hexParts[0], 16);
  const low = Number.parseInt(hexParts[1], 16);
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

// 【補足】IPv6 のプライベート/予約済み判定: 未指定（::）、ループバック（::1）、
// ユニークローカル（fc00::/7）、リンクローカル（fe80::/10）。
function isPrivateOrReservedIpv6(value) {
  if (value === '::' || value === '::1' || value === '0:0:0:0:0:0:0:1') {
    return true;
  }

  const firstHextet = Number.parseInt(value.split(':', 1)[0] || '0', 16);
  if (Number.isNaN(firstHextet)) {
    return false;
  }

  return (
    (firstHextet >= 0xfc00 && firstHextet <= 0xfdff) ||
    (firstHextet >= 0xfe80 && firstHextet <= 0xfebf)
  );
}

// 【補足】テスト（scripts/tests/install-script.test.js 等）から使うためのエクスポート。
export {
  EXPECTED_STANDALONE_ARCHIVE_NAMES,
  EXPECTED_RELEASE_ASSET_NAMES,
  isPrivateOrReservedHost,
  redactUrlForLog,
  releaseAssetPaths,
  standaloneArchiveNames,
  verifyReleaseBaseUrl,
  verifyReleaseDirectory,
};

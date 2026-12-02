/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル（SKILL.md とその付属ファイル）を GitHub からダウンロードする処理。
// skill-management.ts の installSkillFromUrl() が downloadSkill() を呼ぶ。
// クライアントから渡された URL でサーバー側（このプロセス）が HTTP 取得を行うため、セキュリティ対策が中心になる:
// - SSRF（Server-Side Request Forgery）対策: 取得先を GitHub のホストに限定し、HTTPS を必須にし、
//   リダイレクトも 1 ホップずつ検証する。
// - 資源枯渇対策: ダウンロードサイズ・解凍後サイズ・ディレクトリ深さ・ファイル数に上限を設ける
//   （解凍爆弾（decompression bomb）対策としてストリーミング解凍中に打ち切る）。
// ダウンロード方式:
// 1. URL が GitHub の `.../blob/<ref>/<dir>/SKILL.md` 形式なら、ディレクトリ全体を取得する
//    （まず GitHub Contents API で再帰的に列挙、失敗したら codeload の tar.gz アーカイブにフォールバック）。
// 2. それ以外は SKILL.md 単体として取得する（blob URL なら raw.githubusercontent.com の URL に変換）。
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { RequestError } from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as path from 'node:path';
import { createGunzip } from 'node:zlib';

const debugLogger = createDebugLogger('ACP_AGENT');

// 【補足】以下 3 つは skill-management.ts にある同名関数と同じ実装の入力検証ヘルパー（ファイルごとに複製されている）。
function toRecord(value: unknown): Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readOptionalString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected string`,
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readRequiredString(value: unknown, fieldName: string): string {
  const stringValue = readOptionalString(value, fieldName);
  if (!stringValue) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing ${fieldName}`,
    );
  }
  return stringValue;
}

// 【補足】ダウンロードした 1 ファイル（スキルディレクトリからの相対パスとバイト列）。
type DownloadedSkillFile = {
  relativePath: string;
  content: Uint8Array;
};

// 【補足】ダウンロード結果。skillContent は SKILL.md の内容（UTF-8 文字列）、files は書き出す全ファイル。
type DownloadedSkill = {
  skillContent: string;
  files: DownloadedSkillFile[];
};

// 【補足】`https://github.com/<owner>/<repo>/blob/<ref>/<filePath>` を分解したもの。
type GitHubBlobSkillUrl = {
  owner: string;
  repo: string;
  ref: string;
  filePath: string;
};

// Skill downloads must come from the GitHub host set. Restricting the host
// here prevents the client-supplied `sourceUrl` from driving server-side
// fetches at internal/loopback/link-local endpoints (SSRF), e.g.
// `http://169.254.169.254/` cloud-metadata or `http://localhost:<port>/`.
//
// 日本語
// スキルのダウンロード元は GitHub のホスト群に限らなければならない。ここでホストを制限することで、
// クライアントが指定する `sourceUrl` によって、内部・ループバック・リンクローカルのエンドポイントへの
// サーバー側取得（SSRF）を引き起こされるのを防ぐ。例: クラウドのメタデータ `http://169.254.169.254/` や
// `http://localhost:<port>/`。
const ALLOWED_SKILL_SOURCE_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'api.github.com',
]);

// 【補足】URL が妥当で、HTTPS で、許可ホストのいずれかであることを確認する。満たさなければ invalidParams エラー。
// downloadSkill() の入口と、GitHub API が返す download_url の検証の両方で使う。
function assertAllowedSkillSourceUrl(sourceUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    throw RequestError.invalidParams(
      undefined,
      'Skill sourceUrl must be a valid URL',
    );
  }
  // Require HTTPS: a plaintext http: fetch of skill content (which can include
  // executable hooks) is MITM-able by a network-position attacker, so the host
  // allowlist alone is not sufficient. All supported GitHub hosts serve HTTPS.
  // 日本語: HTTPS を必須にする。スキルの内容（実行可能なフックを含み得る）を平文の http: で取得すると、
  // ネットワーク上の攻撃者による中間者攻撃（MITM）を受け得るので、ホストの許可リストだけでは不十分。
  // 対応する GitHub のホストはすべて HTTPS を提供している。
  if (parsed.protocol !== 'https:') {
    throw RequestError.invalidParams(
      undefined,
      'Skill sourceUrl must be an HTTPS URL',
    );
  }
  if (!ALLOWED_SKILL_SOURCE_HOSTS.has(parsed.hostname)) {
    throw RequestError.invalidParams(
      undefined,
      'Skill sourceUrl host is not allowed (only github.com sources are supported)',
    );
  }
}

// 【補足】github.com の blob URL を分解する。github.com 以外や blob 形式でない場合は null（＝単体ファイル扱い）。
// パスを `/` で分割し、[owner, repo, 'blob', ref, ...filePath] の並びを期待する。
// 【補足】ref は 1 セグメントとして扱うため、`feature/x` のようにスラッシュを含むブランチ名は正しく分解できない【推測】。
function parseGitHubBlobSkillUrl(sourceUrl: string): GitHubBlobSkillUrl | null {
  const parsed = new URL(sourceUrl);
  // HTTPS-only, consistent with assertAllowedSkillSourceUrl (skill content can
  // include executable hooks, so plaintext http: is MITM-able).
  // 日本語: assertAllowedSkillSourceUrl と同様に HTTPS のみを許可する（スキルの内容は実行可能なフックを
  // 含み得るため、平文の http: は中間者攻撃を受け得る）。
  if (parsed.protocol !== 'https:') {
    throw RequestError.invalidParams(
      undefined,
      'Skill sourceUrl must be an HTTPS URL',
    );
  }

  if (parsed.hostname !== 'github.com') return null;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 5 || parts[2] !== 'blob') return null;

  const owner = parts[0];
  const repo = parts[1];
  const ref = parts[3];
  const filePathParts = parts.slice(4);
  if (!owner || !repo || !ref || filePathParts.length === 0) return null;

  return {
    owner,
    repo,
    ref,
    filePath: filePathParts.join('/'),
  };
}

// 【補足】blob URL（HTML ページ）を、ファイルの生データを返す raw.githubusercontent.com の URL に変換する。
function toRawGitHubUrl(githubUrl: GitHubBlobSkillUrl): string {
  return `https://raw.githubusercontent.com/${githubUrl.owner}/${githubUrl.repo}/${githubUrl.ref}/${githubUrl.filePath}`;
}

// 【補足】GitHub API の URL に埋め込むため、パスの各セグメントを URL エンコードする（`/` 自体は残す）。
// ルート（空または '.'）は空文字にする。
function encodeGitHubPath(filePath: string): string {
  if (!filePath || filePath === '.') return '';
  return filePath.split('/').map(encodeURIComponent).join('/');
}

// 【補足】以下は tar 形式（ustar）を自前で解析するための小さなヘルパー群（外部ライブラリを使わない）。
// tar は 512 バイトのヘッダーブロック＋データブロックの繰り返しで、ヘッダー内の固定位置に
// ファイル名（0〜99）、サイズ（124〜135、8 進数の文字列）、種別フラグ（156）、prefix（345〜499）がある。
// readTarString: 指定範囲を NUL 終端の UTF-8 文字列として読む。
function readTarString(
  archive: Uint8Array,
  offset: number,
  length: number,
): string {
  const bytes = archive.subarray(offset, offset + length);
  const nul = bytes.indexOf(0);
  const end = nul >= 0 ? nul : bytes.length;
  return Buffer.from(bytes.subarray(0, end)).toString('utf8').trim();
}

// 【補足】ヘッダーのサイズ欄（8 進数文字列）を数値に変換する。
function readTarSize(archive: Uint8Array, offset: number): number {
  const raw = readTarString(archive, offset + 124, 12);
  return raw ? Number.parseInt(raw, 8) : 0;
}

// 【補足】全バイトが 0 のブロックか（tar アーカイブの終端マーカー）を判定する。
function isZeroTarBlock(archive: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (archive[offset + i] !== 0) return false;
  }
  return true;
}

// 【補足】ファイルのフルパス。ustar では 100 バイトを超える長いパスを prefix 欄と name 欄に分けて格納する。
function readTarPath(archive: Uint8Array, offset: number): string {
  const name = readTarString(archive, offset, 100);
  const prefix = readTarString(archive, offset + 345, 155);
  return prefix ? `${prefix}/${name}` : name;
}

// 【補足】GitHub の tar.gz は `<repo>-<sha>/` という最上位ディレクトリを持つので、その 1 段目を取り除く。
// 最上位ディレクトリ自身（1 段しかないパス）は空文字になる。
function stripArchiveRoot(filePath: string): string {
  const parts = filePath.split('/').filter(Boolean);
  return parts.length > 1 ? parts.slice(1).join('/') : '';
}

// Bound the work done on untrusted skill archives so a malicious or oversized
// download cannot exhaust memory. Decompression is streamed (createGunzip) and
// aborted the moment the cumulative inflated size crosses the cap, so a
// decompression bomb can never fully inflate into memory.
//
// 日本語
// 信頼できないスキルアーカイブに対して行う処理量に上限を設け、悪意のある・大きすぎるダウンロードで
// メモリを使い果たさないようにする。解凍はストリーミングで行い（createGunzip）、累積の展開サイズが上限を
// 超えた時点で中断するので、解凍爆弾がメモリ上で完全に展開されることはない。
const MAX_SKILL_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MB compressed （圧縮状態で 100 MB）
const MAX_SKILL_DECOMPRESSED_BYTES = 500 * 1024 * 1024; // 500 MB decompressed （解凍後 500 MB）
// Bounds for the GitHub Contents-API directory walk (the archive path is
// already bounded by the byte caps above).
// 日本語: GitHub Contents API でのディレクトリ走査の上限（深さ 16、ファイル数 2000）。
// アーカイブ経路はすでに上のバイト数上限で制限されている。
const MAX_SKILL_API_DIR_DEPTH = 16;
const MAX_SKILL_API_FILE_COUNT = 2000;

// Sentinel so the streaming decompression's size-limit abort can be told apart
// from a genuine gunzip/format error in the catch below.
// 日本語: 番兵（sentinel）用のエラークラス。下の catch で、ストリーミング解凍のサイズ上限による中断を、
// 本物の gunzip / 形式エラーと区別するために使う（instanceof で判定する）。
class DecompressedSizeExceededError extends Error {}

// 【補足】tar.gz のバイト列を解凍・解析し、directoryPath 配下の通常ファイルだけを取り出す。
// 1. 圧縮サイズが上限超過ならエラー。
// 2. gunzip をストリーミングで実行し、累積サイズが上限を超えたら即中断する。
// 3. 512 バイト単位でヘッダーを読み、通常ファイル（種別 '0' または NUL）のうち、最上位ディレクトリを
//    除いたパスが directoryPath で始まるものを、その相対パスとともに集める。
//    ディレクトリやシンボリックリンクなどは無視する（リンク経由の書き込みを避けられる）。
// 取り出したパスの安全性（`..` を含まないか）は、書き込み時に skill-management.ts の
// resolveSkillInstallPath() で検証される。
export async function extractFilesFromTarGz(
  archiveBytes: Uint8Array,
  directoryPath: string,
  // Limits are injectable so the size-guard branches can be exercised in tests
  // without allocating the 100MB/500MB production thresholds.
  // 日本語: 上限値は注入可能にしてあり、本番の 100MB / 500MB を実際に確保しなくても、
  // テストでサイズガードの分岐を通せるようにしている。
  limits: {
    maxCompressedBytes?: number;
    maxDecompressedBytes?: number;
  } = {},
): Promise<DownloadedSkillFile[]> {
  const maxCompressedBytes =
    limits.maxCompressedBytes ?? MAX_SKILL_DOWNLOAD_BYTES;
  const maxDecompressedBytes =
    limits.maxDecompressedBytes ?? MAX_SKILL_DECOMPRESSED_BYTES;

  if (archiveBytes.length > maxCompressedBytes) {
    throw RequestError.invalidParams(
      undefined,
      'Skill archive exceeds the maximum allowed size',
    );
  }

  let archive: Buffer;
  try {
    // Stream the inflate so we can abort as soon as the cumulative output
    // exceeds the cap, instead of materializing the entire decompressed buffer
    // first (a ~1000:1 gzip ratio could otherwise inflate a small archive to
    // many GB before any post-hoc length check fires).
    // 日本語: 解凍をストリーミングで行い、累積出力が上限を超えたらすぐ中断できるようにする。
    // 先に解凍結果全体をバッファに展開する方式だと、事後の長さチェックが働く前に、gzip の圧縮率
    // （約 1000:1）によって小さなアーカイブが何 GB にも膨らみ得る。
    const chunks: Buffer[] = [];
    let total = 0;
    await pipeline(
      // Wrap in an array so the whole archive is emitted as a single chunk;
      // `Readable.from(uint8array)` would otherwise iterate it byte-by-byte.
      // 日本語: 配列で包むことでアーカイブ全体を 1 チャンクとして流す。そうしないと
      // `Readable.from(uint8array)` はそれを 1 バイトずつ反復してしまう。
      Readable.from([Buffer.from(archiveBytes)]),
      createGunzip(),
      // 【補足】解凍結果を受け取る書き込み先。cb にエラーを渡すとパイプライン全体が中断され、
      // pipeline() の Promise がそのエラーで reject される。
      new Writable({
        write(chunk: Buffer, _enc, cb) {
          total += chunk.length;
          if (total > maxDecompressedBytes) {
            cb(new DecompressedSizeExceededError());
            return;
          }
          chunks.push(chunk);
          cb();
        },
      }),
    );
    archive = Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof DecompressedSizeExceededError) {
      throw RequestError.invalidParams(
        undefined,
        'Decompressed skill archive exceeds the maximum allowed size',
      );
    }
    throw RequestError.invalidParams(
      undefined,
      `Failed to decompress skill archive: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const normalizedDirectory = directoryPath.replace(/^\/+|\/+$/g, '');
  // Treat '.' (SKILL.md at the repository root) as the empty prefix; otherwise
  // the prefix becomes './' and never matches the root-stripped archive paths
  // (e.g. 'SKILL.md'), yielding zero extracted files.
  // 日本語: '.'（リポジトリ直下の SKILL.md）は空の接頭辞として扱う。そうしないと接頭辞が './' になり、
  // 最上位ディレクトリを除いたアーカイブ内パス（例: 'SKILL.md'）と一致せず、取り出せるファイルが 0 件になる。
  const directoryPrefix =
    normalizedDirectory && normalizedDirectory !== '.'
      ? `${normalizedDirectory}/`
      : '';
  const files: DownloadedSkillFile[] = [];

  for (let offset = 0; offset + 512 <= archive.length; ) {
    if (isZeroTarBlock(archive, offset)) break;

    const fullPath = readTarPath(archive, offset);
    const typeFlag = String.fromCharCode(archive[offset + 156] || 0);
    const size = readTarSize(archive, offset);
    const dataOffset = offset + 512;
    const nextOffset = dataOffset + Math.ceil(size / 512) * 512;

    if (typeFlag === '0' || typeFlag === '\0') {
      const repoPath = stripArchiveRoot(fullPath);
      if (repoPath.startsWith(directoryPrefix)) {
        const relativePath = repoPath.slice(directoryPrefix.length);
        if (relativePath) {
          files.push({
            relativePath,
            content: archive.subarray(dataOffset, dataOffset + size),
          });
        }
      }
    }

    offset = nextOffset;
  }

  return files;
}

// GitHub host suffixes a download may legitimately redirect to (raw/codeload
// commonly 302 to their object CDN for geo/CDN routing). Redirects to anything
// outside these are rejected, preserving the SSRF guard while not breaking
// real downloads.
// 日本語: ダウンロードが正当にリダイレクトされ得る GitHub のホスト接尾辞（raw / codeload は地域・CDN の
// 振り分けのため、オブジェクト CDN へ 302 リダイレクトすることがよくある）。これ以外へのリダイレクトは拒否し、
// 実際のダウンロードを壊さずに SSRF ガードを維持する。
const ALLOWED_REDIRECT_HOST_SUFFIXES = [
  '.githubusercontent.com',
  '.github.com',
  // Note: '.github.io' is intentionally excluded — *.github.io are
  // user-controlled GitHub Pages sites, so allowing redirects there would
  // reopen the SSRF/exfiltration surface this allowlist exists to close.
  // 日本語: 注意: '.github.io' は意図的に除外している。*.github.io はユーザーが管理する GitHub Pages の
  // サイトなので、そこへのリダイレクトを許すと、この許可リストが塞ぐための SSRF / 情報持ち出しの攻撃面が再び開く。
];

// 【補足】リダイレクト先として許可するホストか。許可ホストそのもの、または許可接尾辞で終わるホスト。
// 接尾辞は先頭に `.` を含むので、`evilgithub.com` のようなホストは一致しない。
function isAllowedSkillFetchHost(hostname: string): boolean {
  if (ALLOWED_SKILL_SOURCE_HOSTS.has(hostname)) return true;
  return ALLOWED_REDIRECT_HOST_SUFFIXES.some((suffix) =>
    hostname.endsWith(suffix),
  );
}

/**
 * Fetch that follows redirects manually, validating every hop stays on an
 * allowed GitHub host over HTTPS. This keeps the SSRF protection of
 * `redirect: 'manual'` (a malicious repo cannot bounce the fetch to an internal
 * endpoint) while still following GitHub's legitimate CDN redirects, which
 * plain `redirect: 'manual'` would surface as a download failure.
 *
 * 日本語
 * リダイレクトを手動で辿る fetch。各ホップが HTTPS で許可された GitHub のホストにとどまることを検証する。
 * これにより `redirect: 'manual'` の SSRF 防御（悪意あるリポジトリが取得を内部エンドポイントへ跳ね返せない）を
 * 保ちつつ、素の `redirect: 'manual'` ではダウンロード失敗として表面化してしまう、GitHub の正当な CDN
 * リダイレクトも辿れるようにする。
 *
 * 【補足】3xx 以外の応答、または Location ヘッダーの無い 3xx はそのまま返す。相対 URL の Location は
 * 現在の URL を基準に解決する。maxRedirects 回を超えたらエラー。
 */
export async function fetchAllowedGitHub(
  url: string,
  init: RequestInit = {},
  maxRedirects = 5,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetch(current, { ...init, redirect: 'manual' });
    if (response.status < 300 || response.status >= 400) {
      return response;
    }
    const location = response.headers?.get('location');
    if (!location) return response;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw RequestError.invalidParams(
        undefined,
        'Skill download redirected to an invalid URL',
      );
    }
    if (next.protocol !== 'https:' || !isAllowedSkillFetchHost(next.hostname)) {
      throw RequestError.invalidParams(
        undefined,
        'Skill download redirected to a disallowed host',
      );
    }
    current = next.toString();
  }
  throw RequestError.invalidParams(
    undefined,
    'Skill download exceeded the maximum number of redirects',
  );
}

// Read a response body while enforcing a hard byte cap against the *actual*
// streamed bytes. The Content-Length pre-checks at the call sites are advisory
// only — a server that omits the header (chunked transfer, CDN redirect) could
// otherwise stream an arbitrarily large body straight into memory via
// `arrayBuffer()`.
//
// 日本語
// レスポンス本文を読み込みつつ、*実際に* 流れてきたバイト数に対して厳格な上限を適用する。呼び出し側での
// Content-Length の事前チェックは参考程度にすぎない。ヘッダーを省略するサーバー（チャンク転送、CDN リダイレクト）は、
// そうしないと `arrayBuffer()` を通じて任意の大きさの本文をそのままメモリに流し込めてしまう。
//
// 【補足】body.getReader() で Web Streams のリーダーを取り、チャンクごとに読む。上限超過時は reader.cancel() で
// 接続側の読み取りも打ち切る。最後に全チャンクを 1 つの Uint8Array に連結する。
async function readBodyWithLimit(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const body = response.body;
  if (!body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw RequestError.invalidParams(
        undefined,
        'Skill download exceeds the maximum allowed size',
      );
    }
    return buf;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw RequestError.invalidParams(
        undefined,
        'Skill download exceeds the maximum allowed size',
      );
    }
    chunks.push(value);
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

// 【補足】URL から（リダイレクト検証付きで）バイト列を取得する。HTTP エラー、Content-Length が上限超過、
// 実際の本文が上限超過のいずれでもエラー。
async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetchAllowedGitHub(url);
  if (!response.ok) {
    throw RequestError.invalidParams(
      undefined,
      `Failed to download skill (${response.status})`,
    );
  }

  const contentLength = response.headers?.get('content-length');
  if (contentLength) {
    const declaredSize = Number.parseInt(contentLength, 10);
    if (
      Number.isFinite(declaredSize) &&
      declaredSize > MAX_SKILL_DOWNLOAD_BYTES
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Skill download exceeds the maximum allowed size',
      );
    }
  }

  return readBodyWithLimit(response, MAX_SKILL_DOWNLOAD_BYTES);
}

// 【補足】SKILL.md 単体を取得する。blob URL なら raw URL に変換して取得し、ファイル名は常に 'SKILL.md' とする。
async function downloadSingleSkillFile(
  sourceUrl: string,
): Promise<DownloadedSkill> {
  const githubUrl = parseGitHubBlobSkillUrl(sourceUrl);
  const fetchUrl = githubUrl ? toRawGitHubUrl(githubUrl) : sourceUrl;
  const content = await fetchBytes(fetchUrl);
  return {
    skillContent: Buffer.from(content).toString('utf8'),
    files: [{ relativePath: 'SKILL.md', content }],
  };
}

// 【補足】codeload.github.com からリポジトリ全体の tar.gz を取得し、スキルディレクトリ配下のファイルを取り出す
// （API 経由の取得が失敗したときのフォールバック）。
async function downloadGitHubSkillDirectoryFromArchive(
  githubUrl: GitHubBlobSkillUrl,
  directoryPath: string,
): Promise<DownloadedSkillFile[]> {
  const archiveUrl = `https://codeload.github.com/${githubUrl.owner}/${githubUrl.repo}/tar.gz/${encodeURIComponent(
    githubUrl.ref,
  )}`;
  const response = await fetchAllowedGitHub(archiveUrl, {
    headers: {
      'User-Agent': 'qwen-code',
    },
  });
  if (!response.ok) {
    throw RequestError.invalidParams(
      undefined,
      `Failed to download GitHub skill archive (${response.status})`,
    );
  }

  // Reject oversized archives by declared Content-Length before buffering the
  // whole body into memory, mirroring the guard in fetchBytes.
  // 日本語: 本文全体をメモリにバッファする前に、宣言された Content-Length で大きすぎるアーカイブを拒否する
  // （fetchBytes のガードと同じ）。
  const contentLength = response.headers?.get('content-length');
  if (contentLength) {
    const declaredSize = Number.parseInt(contentLength, 10);
    if (
      Number.isFinite(declaredSize) &&
      declaredSize > MAX_SKILL_DOWNLOAD_BYTES
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Skill archive exceeds the maximum allowed size',
      );
    }
  }

  return extractFilesFromTarGz(
    await readBodyWithLimit(response, MAX_SKILL_DOWNLOAD_BYTES),
    directoryPath,
  );
}

// 【補足】GitHub Contents API（/repos/{owner}/{repo}/contents/{path}?ref=...）でディレクトリの項目一覧を取得する。
// 応答が配列でない（＝ディレクトリではなくファイルを指している等）場合はエラー。
// 認証なしで呼ぶので API のレート制限に掛かり得るが、その場合は呼び出し元がアーカイブ経路へフォールバックする。
async function fetchGitHubDirectoryItems(
  githubUrl: GitHubBlobSkillUrl,
  directoryPath: string,
): Promise<unknown[]> {
  const encodedPath = encodeGitHubPath(directoryPath);
  const apiUrl = `https://api.github.com/repos/${githubUrl.owner}/${githubUrl.repo}/contents/${encodedPath}?ref=${encodeURIComponent(githubUrl.ref)}`;
  const response = await fetchAllowedGitHub(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'qwen-code',
    },
  });
  if (!response.ok) {
    throw RequestError.invalidParams(
      undefined,
      `Failed to list GitHub skill files (${response.status})`,
    );
  }

  const data = await response.json();
  if (!Array.isArray(data)) {
    throw RequestError.invalidParams(
      undefined,
      'GitHub skill URL must point to a directory-backed SKILL.md file',
    );
  }
  return data;
}

// 【補足】GitHub Contents API でディレクトリを再帰的に辿り、全ファイルをダウンロードする。
// budget（ファイル数・累計バイト数）は再帰呼び出し間で同じオブジェクトを共有し、全体での上限を検査する。
// 'dir' は再帰、'file' はダウンロード、それ以外（symlink や submodule）は無視する。
async function downloadGitHubSkillDirectoryFromApi(
  githubUrl: GitHubBlobSkillUrl,
  directoryPath: string,
  relativeRoot = '',
  // Bound the recursive API walk so a crafted repo (deeply nested dirs, huge
  // file counts, or large cumulative size) can't exhaust memory/time. The
  // archive fallback already enforces size caps; this gives the API path
  // equivalent guards.
  // 日本語: API による再帰走査に上限を設け、細工されたリポジトリ（深い入れ子、膨大なファイル数、
  // 大きな累計サイズ）でメモリや時間を使い果たさないようにする。アーカイブ経路のフォールバックは
  // すでにサイズ上限を課しているので、これで API 経路にも同等のガードを与える。
  depth = 0,
  budget: { files: number; bytes: number } = { files: 0, bytes: 0 },
): Promise<DownloadedSkillFile[]> {
  if (depth > MAX_SKILL_API_DIR_DEPTH) {
    throw RequestError.invalidParams(
      undefined,
      'Skill directory nesting exceeds the maximum allowed depth',
    );
  }
  const items = await fetchGitHubDirectoryItems(githubUrl, directoryPath);
  const files: DownloadedSkillFile[] = [];

  for (const item of items) {
    const record = toRecord(item);
    const name = readRequiredString(record['name'], 'github.name');
    const itemPath = readRequiredString(record['path'], 'github.path');
    const type = readRequiredString(record['type'], 'github.type');
    const relativePath = relativeRoot
      ? path.posix.join(relativeRoot, name)
      : name;

    if (type === 'dir') {
      files.push(
        ...(await downloadGitHubSkillDirectoryFromApi(
          githubUrl,
          itemPath,
          relativePath,
          depth + 1,
          budget,
        )),
      );
      continue;
    }

    if (type !== 'file') continue;
    budget.files += 1;
    if (budget.files > MAX_SKILL_API_FILE_COUNT) {
      throw RequestError.invalidParams(
        undefined,
        'Skill directory contains too many files',
      );
    }
    const downloadUrl = readRequiredString(
      record['download_url'],
      'github.download_url',
    );
    // SSRF defense: the API-provided download_url is attacker-influenced, so
    // run it through the same host allowlist + HTTPS check as the initial URL.
    // 日本語: SSRF 対策。API が返す download_url は攻撃者の影響を受け得るので、最初の URL と同じ
    // ホスト許可リスト＋HTTPS のチェックを通す。
    assertAllowedSkillSourceUrl(downloadUrl);
    const content = await fetchBytes(downloadUrl);
    budget.bytes += content.length;
    if (budget.bytes > MAX_SKILL_DECOMPRESSED_BYTES) {
      throw RequestError.invalidParams(
        undefined,
        'Skill directory exceeds the maximum allowed size',
      );
    }
    files.push({
      relativePath,
      content,
    });
  }

  return files;
}

// 【補足】まず API 経由で取得を試み、何らかの理由（レート制限、上限超過、形式不正など）で失敗したら
// 警告ログを出して tar.gz アーカイブ経由で取得し直す。
async function downloadGitHubSkillDirectory(
  githubUrl: GitHubBlobSkillUrl,
  directoryPath: string,
): Promise<DownloadedSkillFile[]> {
  const apiFiles = await downloadGitHubSkillDirectoryFromApi(
    githubUrl,
    directoryPath,
  ).catch((error) => {
    debugLogger.warn(
      'GitHub API directory listing failed, falling back to archive download:',
      error,
    );
    return null;
  });
  if (apiFiles) return apiFiles;

  return downloadGitHubSkillDirectoryFromArchive(githubUrl, directoryPath);
}

// 【補足】公開エントリポイント（skill-management.ts から呼ばれる）。
// 1. URL を検証（HTTPS・許可ホスト）。
// 2. github.com の blob URL で末尾が SKILL.md なら、そのディレクトリ全体をダウンロードし、SKILL.md が
//    含まれていることを確認する。
// 3. それ以外は SKILL.md 単体としてダウンロードする。
export async function downloadSkill(
  sourceUrl: string,
): Promise<DownloadedSkill> {
  assertAllowedSkillSourceUrl(sourceUrl);
  const githubUrl = parseGitHubBlobSkillUrl(sourceUrl);
  if (!githubUrl || path.posix.basename(githubUrl.filePath) !== 'SKILL.md') {
    return downloadSingleSkillFile(sourceUrl);
  }

  const skillDirectory = path.posix.dirname(githubUrl.filePath);
  const files = await downloadGitHubSkillDirectory(githubUrl, skillDirectory);
  const skillFile = files.find((file) => file.relativePath === 'SKILL.md');
  if (!skillFile) {
    throw RequestError.invalidParams(
      undefined,
      'GitHub skill directory does not contain SKILL.md',
    );
  }

  return {
    skillContent: Buffer.from(skillFile.content).toString('utf8'),
    files,
  };
}

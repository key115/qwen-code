/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { spawn, execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import type { Stats } from 'node:fs';
import type { Response as UndiciResponse } from 'undici';
import * as tar from 'tar';
import type { ReadEntry } from 'tar';
import semver from 'semver';
import type { JsRuntime } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import {
  hasStandaloneArchiveLayout,
  standaloneRuntimePaths,
} from '../utils/installationInfo.js';
import { loadUndici } from '../utils/load-undici.js';
import { verifySignature } from '../utils/standalone-update-verify.js';
import { updateEventEmitter } from '../utils/updateEventEmitter.js';
import { t } from '../i18n/index.js';

// 【補足】このファイルの役割: npm 経由ではなく「スタンドアロン版」（Node/Bun ランタイム同梱のアーカイブを
// ~/.local/lib/qwen-code などに展開したインストール）の自己更新を行う。主な処理の流れ:
// 1. 配布元（Aliyun OSS → GitHub Releases の順、または QWEN_UPDATE_BASE_URL）からアーカイブをダウンロード
// 2. SHA256SUMS（と Ed25519 署名 SHA256SUMS.sig）でチェックサム検証
// 3. パストラバーサル等を防ぎつつ一時ディレクトリへ展開し、manifest.json とレイアウトを検証
// 4. 新しいバイナリを実際に起動するスモークテスト
// 5. 既存インストールと入れ替え（Unix は rename、Windows は終了後に動く .bat スクリプトで遅延入れ替え）
// 6. ~/.local/bin/qwen ラッパーと PATH 設定の確保、旧版（.old）を /doctor のロールバック用に保存
// 主な呼び出し元: ui/handleAutoUpdate.ts（自動更新）、ui/commands/update-command.ts と commands/update.ts
// （qwen update / /update）、ui/update-relaunch.ts、serve/routes/daemon-update.ts、
// ui/commands/doctorCommand.ts（rollbackStandaloneUpdate）。
// 【補足】セキュリティ上重要なファイル。ダウンロードしたものを実行環境に置くため、署名・チェックサム・
// 展開パス・シェル埋め込み文字列の検証が随所にあり、失敗時は「安全側に倒す（fail closed）」設計になっている。

const debugLogger = createDebugLogger('STANDALONE_UPDATE');

// 【補足】配布元 URL。まず Aliyun OSS（中国本土からの取得を速くするため【推測】）、失敗時に GitHub Releases。
const OSS_BASE =
  'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code';
const GITHUB_BASE = 'https://github.com/QwenLM/qwen-code/releases/download';
const FETCH_TIMEOUT_MS = 30_000;
const ARCHIVE_TIMEOUT_MS = 300_000; // 5 min — archives are 50–150 MB （5 分。アーカイブは 50〜150 MB あるため）

// 【補足】配布しているプラットフォーム（OS-CPU アーキテクチャ）の一覧。これ以外は更新対象にしない。
const VALID_TARGETS = new Set([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win-x64',
]);

const SEMVER_RE = /^v?\d+\.\d+\.\d+(-[\w.]+)?$/;

// True for a concrete version this updater can route: no dist-tags, no build
// metadata, no leading zeros. normalizeVersion throws on anything else, so
// every comparison against an untrusted version must gate on this first.
// この更新処理が扱える具体的なバージョンなら true: dist-tag（latest 等）なし、ビルドメタデータ（+xxx）なし、
// 先頭ゼロなし。normalizeVersion はそれ以外では例外を投げるため、信頼できないバージョンとの比較はすべて
// 先にこの判定を通さなければならない。
function isConcreteVersion(version: string): boolean {
  return SEMVER_RE.test(version) && semver.valid(version) !== null;
}

// 【補足】tar の filter コールバックに渡されうるエントリの型。tar ライブラリは状況により
// fs.Stats か ReadEntry を渡すため、どちらでも扱えるようユニオン型にしている。
type TarFilterEntry = Stats | ReadEntry | { type?: string; linkpath?: unknown };

// 【補足】バージョン文字列を "v1.2.3" 形式（配布 URL のパス部分）に正規化する。不正な形式なら例外。
export function normalizeVersion(version: string): string {
  if (!isConcreteVersion(version)) {
    throw new Error(`Invalid version format: ${version}`);
  }
  return version.startsWith('v') ? version : `v${version}`;
}

function validateTarget(target: string): void {
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`Unknown target: ${target}`);
  }
}

// 【補足】ダウンロードするアーカイブのファイル名。Windows は zip、それ以外は tar.gz。
// Bun ランタイム版（OpenTUI レンダラーのプレビュー版）はファイル名に '-opentui-preview' が付く。
function archiveFilename(target: string, runtime: JsRuntime): string {
  const ext = target.startsWith('win') ? 'zip' : 'tar.gz';
  const suffix = runtime === 'bun' ? '-opentui-preview' : '';
  return `qwen-code-${target}${suffix}.${ext}`;
}

// 【補足】PowerShell の単一引用符文字列内でのエスケープ（' を '' にする）。パスの埋め込み時に使う。
function escapePS(s: string): string {
  return s.replace(/'/g, "''");
}

// 【補足】環境変数 QWEN_UPDATE_BASE_URL（社内ミラー等の配布元を差し替える設定）を検証して返す。
// HTTPS 必須・認証情報やクエリ・フラグメント・空白を含まないこと。不正なら例外にして、
// 中間者攻撃や URL 組み立ての誤りで意図しない場所から取得するのを防ぐ。末尾の / は取り除く。
function resolveUpdateBaseUrl(): string | undefined {
  const value = process.env['QWEN_UPDATE_BASE_URL']?.trim();
  if (!value) return undefined;

  const invalidUrl = () =>
    new Error(
      'QWEN_UPDATE_BASE_URL must be an absolute HTTPS URL without credentials, query parameters, or a fragment.',
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidUrl();
  }
  if (
    !/^https:\/\//i.test(value) ||
    url.username ||
    url.password ||
    /[?#\s]/.test(value)
  ) {
    throw invalidUrl();
  }
  return url.href.replace(/\/+$/, '');
}

// 【補足】1 つの URL を取得する。例外を投げず、成功なら { response }、失敗なら { error } を返す
// （戻り値の型は「どちらか一方だけを持つ」ユニオン型）。HTTP エラー時はボディを cancel して接続を解放する。
// AbortSignal.timeout() で指定時間後に自動中断するシグナルを作り、ハングを防ぐ。
async function tryFetch(
  url: string,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<
  | { response: UndiciResponse; error?: undefined }
  | { response?: undefined; error: Error }
> {
  try {
    // Lazy-load undici so it stays out of the eager startup closure
    // (issue #7264).
    // undici は遅延読み込みにして、起動時に即読み込まれるモジュール群から外しておく（issue #7264）。
    const { fetch } = await loadUndici();
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return { response: res };
    await res.body?.cancel().catch(() => {});
    return { error: new Error(`HTTP ${res.status} ${res.statusText}`) };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    debugLogger.debug(`Fetch failed for ${url}: ${error.message}`);
    return { error };
  }
}

// 【補足】ファイルを取得する。baseUrl 指定時はそこだけを使い（フォールバックしない）、
// 未指定なら OSS → GitHub の順に試す。両方失敗したら両方のエラー内容をまとめて例外にする。
async function downloadWithFallback(
  versionPath: string,
  filename: string,
  timeoutMs = FETCH_TIMEOUT_MS,
  baseUrl?: string,
): Promise<UndiciResponse> {
  if (baseUrl) {
    const result = await tryFetch(
      `${baseUrl}/${versionPath}/${filename}`,
      timeoutMs,
    );
    if (result.response) return result.response;
    throw new Error(
      `Failed to download ${filename} from QWEN_UPDATE_BASE_URL: ${result.error.message}`,
    );
  }

  const ossUrl = `${OSS_BASE}/${versionPath}/${filename}`;
  const ossResult = await tryFetch(ossUrl, timeoutMs);
  if (ossResult.response) return ossResult.response;

  const ghUrl = `${GITHUB_BASE}/${versionPath}/${filename}`;
  const ghResult = await tryFetch(ghUrl, timeoutMs);
  if (ghResult.response) return ghResult.response;

  throw new Error(
    `Failed to download ${filename}: OSS (${ossResult.error?.message ?? 'unknown'}), GitHub (${ghResult.error?.message ?? 'unknown'})`,
  );
}

// 【補足】ダウンロードしたアーカイブの SHA-256 ハッシュ値（actualHash）を、配布元の SHA256SUMS に
// 記載された値と比較する。SHA256SUMS 自体は Ed25519 署名（SHA256SUMS.sig）があれば検証する
// （utils/standalone-update-verify.ts の verifySignature。不一致なら例外）。
async function verifyChecksum(
  actualHash: string,
  filename: string,
  versionPath: string,
  baseUrl?: string,
): Promise<void> {
  const response = await downloadWithFallback(
    versionPath,
    'SHA256SUMS',
    FETCH_TIMEOUT_MS,
    baseUrl,
  );
  const text = await response.text();

  // Ed25519 signature verification of SHA256SUMS.
  // NOTE: Currently uses a test key. Once release CI signs with the production
  // key and publishes SHA256SUMS.sig, set QWEN_REQUIRE_SIGNATURE=1 to enforce.
  // Until then, verification is best-effort (passes when .sig exists, warns when not).
  // SHA256SUMS の Ed25519 署名検証。
  // 注意: 現在はテスト用の鍵を使っている。リリース CI が本番鍵で署名し SHA256SUMS.sig を公開するように
  // なったら、QWEN_REQUIRE_SIGNATURE=1 を設定して強制する。
  // それまでは検証はベストエフォート（.sig があれば検証して通し、無ければ警告する）。
  const requireSig = process.env['QWEN_REQUIRE_SIGNATURE'] === '1';
  let sigResponse: UndiciResponse | undefined;
  try {
    sigResponse = await downloadWithFallback(
      versionPath,
      'SHA256SUMS.sig',
      FETCH_TIMEOUT_MS,
      baseUrl,
    );
  } catch (err) {
    debugLogger.debug('SHA256SUMS.sig not available:', err);
  }
  if (sigResponse) {
    const sigContent = await sigResponse.text();
    verifySignature(text, sigContent.trim());
    debugLogger.info('SHA256SUMS signature verified.');
  } else if (requireSig) {
    throw new Error(
      'SHA256SUMS.sig not found and QWEN_REQUIRE_SIGNATURE=1 is set',
    );
  } else {
    debugLogger.warn(
      'SHA256SUMS.sig not available — update integrity relies on SHA256 checksum only. ' +
        'Set QWEN_REQUIRE_SIGNATURE=1 to enforce signature verification.',
    );
  }

  const expectedLine = text.split('\n').find((line) => {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) return false;
    // Handle GNU coreutils binary-mode prefix: "hash *filename"
    // GNU coreutils のバイナリモードの接頭辞（"ハッシュ *ファイル名"）に対応する
    const name = parts[parts.length - 1]!.replace(/^\*/, '');
    return name === filename;
  });
  if (!expectedLine) {
    throw new Error(`No checksum found for ${filename} in SHA256SUMS`);
  }
  const expectedHash = expectedLine.trim().split(/\s+/)[0]!;

  if (actualHash !== expectedHash) {
    throw new Error(
      `Checksum mismatch: expected ${expectedHash}, got ${actualHash}`,
    );
  }
}

const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024; // 512 MB （ダウンロードサイズの上限）

// 【補足】アーカイブをストリーミングでファイルへ保存しつつ SHA-256 を計算し、16 進のハッシュ文字列を返す。
// サイズ上限は 2 段階で守る: (1) Content-Length ヘッダーで事前に拒否、(2) ヘッダーが嘘・無しでも
// Transform ストリーム（sizeGuard）で実際に流れたバイト数を数えて超過したらエラーで中断。
// pipeline() は Web ストリーム → Transform → ファイル書き込みストリームをつなぎ、どこかでエラーが
// 起きれば全体を破棄して reject する（Node のストリームのバックプレッシャー制御も自動で行う）。
async function downloadToFile(
  versionPath: string,
  filename: string,
  destPath: string,
  baseUrl?: string,
): Promise<string> {
  const response = await downloadWithFallback(
    versionPath,
    filename,
    ARCHIVE_TIMEOUT_MS,
    baseUrl,
  );
  const body = response.body;
  if (!body) throw new Error('Empty response body');

  const contentLength = response.headers.get('content-length');
  if (contentLength && parseInt(contentLength, 10) > MAX_DOWNLOAD_BYTES) {
    await body.cancel().catch(() => {});
    throw new Error(
      `Download too large: ${contentLength} bytes exceeds ${MAX_DOWNLOAD_BYTES} limit`,
    );
  }

  const hash = createHash('sha256');
  let bytesWritten = 0;
  const dest = fs.createWriteStream(destPath);
  const sizeGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytesWritten += chunk.length;
      if (bytesWritten > MAX_DOWNLOAD_BYTES) {
        callback(
          new Error(`Download exceeded ${MAX_DOWNLOAD_BYTES} byte limit`),
        );
      } else {
        hash.update(chunk);
        callback(null, chunk);
      }
    },
  });
  await pipeline(Readable.fromWeb(body), sizeGuard, dest);
  return hash.digest('hex');
}

// 【補足】candidate が base ディレクトリ内（base 自身を含む）にあるかを判定する。
// path.relative の結果が '..' で始まる、または絶対パス（Windows で別ドライブ）なら外側。
function isPathInside(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate);
  return (
    rel === '' ||
    (!!rel &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel))
  );
}

// 【補足】tar エントリのパスを / 区切りに正規化する。空要素や '.' は除き、'..' を含む・空になる場合は
// null（不正）を返す。\ も区切りとして扱い、Windows 形式のパスによる回避も防ぐ。
function normalizeTarEntryPath(entryPath: string): string | null {
  const parts = entryPath
    .split(/[\\/]+/)
    .filter((part) => part && part !== '.');
  if (parts.length === 0 || parts.includes('..')) {
    return null;
  }
  return parts.join('/');
}

// 【補足】シンボリックリンクのリンク先が安全か判定する。絶対パスのリンク先は拒否し、相対パスの場合は
// エントリの位置から解決したリンク先が、アーカイブの最上位ディレクトリ（例: qwen-code/）の中に
// 収まっていることを要求する。展開先の外を指すシンボリックリンクを経由した書き込み攻撃を防ぐため。
export function isSafeTarLinkTarget(
  entryPath: string,
  linkPath: string,
  resolvedDest: string,
): boolean {
  if (path.posix.isAbsolute(linkPath) || path.win32.isAbsolute(linkPath)) {
    return false;
  }
  const normalizedEntryPath = normalizeTarEntryPath(entryPath);
  if (!normalizedEntryPath) {
    return false;
  }
  const archiveRoot = normalizedEntryPath.split('/')[0];
  const linkTarget = path.resolve(
    resolvedDest,
    path.posix.dirname(normalizedEntryPath),
    linkPath,
  );
  return isPathInside(path.join(resolvedDest, archiveRoot), linkTarget);
}

// 【補足】エントリ種別を文字列で得る。ReadEntry なら type プロパティ、fs.Stats なら isFile() 等で判定する。
// `'type' in entry` は「そのプロパティを持つか」で型を絞り込む TypeScript の in 演算子による型ガード。
function getTarEntryType(entry: TarFilterEntry): string | undefined {
  if ('type' in entry) return entry.type;
  if ('isFile' in entry && entry.isFile()) return 'File';
  if ('isDirectory' in entry && entry.isDirectory()) return 'Directory';
  if ('isSymbolicLink' in entry && entry.isSymbolicLink()) {
    return 'SymbolicLink';
  }
  return undefined;
}

// 【補足】tar.extract の filter から呼ばれ、展開してよいエントリかを判定する。
// 通常ファイル・ディレクトリ・シンボリックリンク以外（ハードリンク、デバイスファイル等）は拒否し、
// シンボリックリンクはリンク先も検証する。false を返したエントリは展開されない。
export function isSafeTarEntry(
  entryPath: string,
  entry: TarFilterEntry,
  resolvedDest: string,
): boolean {
  if (!isSafeTarEntryPath(entryPath)) return false;
  const entryType = getTarEntryType(entry);
  const linkPath = 'linkpath' in entry ? entry.linkpath : undefined;

  if (
    entryType !== 'File' &&
    entryType !== 'Directory' &&
    entryType !== 'SymbolicLink'
  ) {
    return false;
  }

  if (entryType === 'SymbolicLink') {
    if (linkPath === undefined) return false;
    return isSafeTarLinkTarget(entryPath, String(linkPath), resolvedDest);
  }

  return true;
}

function isAlreadyExistsError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'EEXIST'
  );
}

// 【補足】展開後の多層防御（defense-in-depth）チェック。展開先のすべて（または symlinksOnly なら
// シンボリックリンクだけ）について realpath（リンクをすべて解決した実パス）を求め、展開先の外を指していれば
// 展開先を丸ごと削除して例外にする。解決できない（壊れたリンク等）場合も同様に拒否する。
function validateExtractedPaths(
  resolvedDest: string,
  options: { symlinksOnly?: boolean } = {},
): void {
  const entries = fs.readdirSync(resolvedDest, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    if (options.symlinksOnly && !entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(
      String(entry.parentPath || entry.path),
      entry.name,
    );
    let resolved: string;
    try {
      resolved = fs.realpathSync(fullPath);
    } catch (err) {
      fs.rmSync(resolvedDest, { recursive: true, force: true });
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Invalid archive entry: ${entry.name} could not be resolved (${detail})`,
      );
    }
    if (!isPathInside(resolvedDest, resolved)) {
      fs.rmSync(resolvedDest, { recursive: true, force: true });
      throw new Error(
        `Path traversal detected in archive: ${entry.name} resolves to ${resolved}`,
      );
    }
  }
}

// 【補足】エントリパス自体の安全性: 空でない、POSIX/Windows どちらの意味でも絶対パスでない、'..' を含まない。
export function isSafeTarEntryPath(entryPath: string): boolean {
  if (entryPath.length === 0) return false;
  if (path.posix.isAbsolute(entryPath) || path.win32.isAbsolute(entryPath)) {
    return false;
  }
  return normalizeTarEntryPath(entryPath) !== null;
}

// 【補足】アーカイブを destDir に展開する。Windows は PowerShell の Expand-Archive（zip）、
// それ以外は tar ライブラリ（filter で危険なエントリを事前に除外）を使う。どちらも展開後に
// validateExtractedPaths で再検証する。
async function extractArchive(
  archivePath: string,
  destDir: string,
  target: string,
): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });

  if (target.startsWith('win')) {
    await new Promise<void>((resolve, reject) => {
      const ps = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path '${escapePS(archivePath)}' -DestinationPath '${escapePS(destDir)}' -Force`,
        ],
        { stdio: 'ignore' },
      );
      ps.on('close', (code) =>
        code === 0
          ? resolve()
          : reject(new Error(`Expand-Archive exited with code ${code}`)),
      );
      ps.on('error', reject);
    });
    const resolvedDest = fs.realpathSync(destDir);
    // Windows Expand-Archive has no pre-extraction filter like tar.extract,
    // so keep the full post-extraction traversal scan here. The Unix/tar path
    // can limit its defense-in-depth scan to symlinks because isSafeTarEntry
    // validates regular entry paths and rejects hardlinks before extraction.
    // Windows の Expand-Archive には tar.extract のような展開前フィルターが無いので、ここでは展開後に
    // 全体のトラバーサル検査を行う。Unix/tar 側は、isSafeTarEntry が展開前に通常エントリのパスを検証し
    // ハードリンクを拒否するため、多層防御の検査をシンボリックリンクだけに絞れる。
    validateExtractedPaths(resolvedDest);
  } else {
    const resolvedDest = fs.realpathSync(destDir);
    await tar.extract({
      file: archivePath,
      cwd: destDir,
      preservePaths: false,
      filter: (p, entry) => isSafeTarEntry(p, entry, resolvedDest),
    });
    validateExtractedPaths(fs.realpathSync(destDir), { symlinksOnly: true });
  }
}

/**
 * Runs a command and captures stdout, stderr, and exit code.
 * （コマンドを実行し、標準出力・標準エラー・終了コードを取得する）
 * 【補足】スモークテスト専用。タイムアウト時は SIGKILL で強制終了し、出力は 64KB までに制限する。
 * settled フラグで、コールバックと 'error' イベントの両方から二重に resolve/reject しないようにしている。
 */
function spawnAndCapture(
  command: string,
  args: string[],
  timeoutMs: number,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env = { ...process.env };
  // Probe the shipped interpreter and CLI without inherited startup overrides.
  // 同梱のインタプリタと CLI を、親から引き継いだ起動時の上書き設定なしで検査する。
  // 【補足】NODE_OPTIONS 等が残っていると、新バイナリの単体の健全性を正しく確認できないため削除する。
  for (const key of Object.keys(env)) {
    if (
      /^(NODE_OPTIONS|BUN_OPTIONS|CLI_VERSION|QWEN_CODE_RELAUNCH_ARGS)$/i.test(
        key,
      )
    )
      delete env[key];
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = execFile(
      command,
      args,
      {
        env,
        cwd,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
      },
      (err, out, stderr) => {
        if (settled) return;
        settled = true;
        if (
          err &&
          (('killed' in err && err.killed) || ('signal' in err && err.signal))
        ) {
          reject(new Error('Smoke test timed out'));
          return;
        }
        if (err) {
          const exitCode =
            'code' in err && typeof err.code === 'number' ? err.code : 1;
          resolve({ exitCode, stdout: out || '', stderr: stderr || '' });
          return;
        }
        resolve({ exitCode: 0, stdout: out || '', stderr: stderr || '' });
      },
    );
    child.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new Error('Smoke test failed: unable to start new binary'));
    });
  });
}

/**
 * Verifies the bundled CLI runs and its launcher can load it.
 * Prevents replacing a working install with a broken binary.
 *
 * 日本語
 * 同梱の CLI が実行でき、そのランチャーが CLI を読み込めることを確認する。
 * 動作中のインストールを壊れたバイナリで置き換えてしまうのを防ぐ。
 * 【補足】確認内容は 3 段階:
 * 1. 同梱インタプリタ（node/bun）を起動し、ランタイム種別・OS・CPU が期待どおりか
 * 2. `cli.js --version` が成功し、出力が期待バージョンと一致するか
 * 3. ランチャー `cli-entry.js --help` が終了コード 0 で終わるか
 */
async function smokeTest(
  newInstallDir: string,
  target: string,
  runtime: JsRuntime,
  expectedVersion: string,
): Promise<void> {
  const resolvedInstallDir = path.resolve(newInstallDir);
  const interpreter = target.startsWith('win')
    ? path.join(resolvedInstallDir, runtime, `${runtime}.exe`)
    : path.join(resolvedInstallDir, runtime, 'bin', runtime);
  const cliBin = path.join(resolvedInstallDir, 'lib', 'cli.js');

  if (!fs.existsSync(interpreter)) {
    throw new Error(
      `Smoke test failed: ${runtime} binary not found at ${interpreter}`,
    );
  }
  if (!fs.existsSync(cliBin)) {
    throw new Error(`Smoke test failed: CLI entry not found at ${cliBin}`);
  }

  // The archive and the user's project may both contain bunfig preloads.
  // mkdtemp creates an empty private directory (0700), shared by all probes.
  // アーカイブとユーザーのプロジェクトの両方に bunfig の preload 設定が含まれている可能性がある。
  // mkdtemp は空の非公開ディレクトリ（0700）を作り、全ての検査でそれを作業ディレクトリとして共有する。
  // 【補足】カレントディレクトリの設定ファイルに検査が影響されないよう、空ディレクトリで実行する。
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-smoke-'));
  try {
    const identity = await spawnAndCapture(
      interpreter,
      [
        '-e',
        'console.log(JSON.stringify({runtime:process.versions.bun?"bun":"node",platform:process.platform,arch:process.arch}))',
      ],
      10_000,
      cwd,
    );
    let actual: unknown;
    try {
      actual = JSON.parse(identity.stdout);
    } catch {
      throw new Error('Smoke test failed: invalid interpreter identity');
    }
    const [platform, arch] = target.split('-');
    if (
      identity.exitCode !== 0 ||
      !actual ||
      typeof actual !== 'object' ||
      Array.isArray(actual) ||
      Reflect.get(actual, 'runtime') !== runtime ||
      Reflect.get(actual, 'platform') !==
        (platform === 'win' ? 'win32' : platform) ||
      Reflect.get(actual, 'arch') !== arch
    ) {
      throw new Error(
        'Smoke test failed: interpreter identity does not match the expected runtime and target',
      );
    }

    const { exitCode, stdout } = await spawnAndCapture(
      interpreter,
      [cliBin, '--version'],
      10_000,
      cwd,
    );
    if (exitCode !== 0) {
      throw new Error(
        `Smoke test failed: new binary exited with code ${exitCode}`,
      );
    }
    const version = stdout.trim();
    if (!SEMVER_RE.test(version)) {
      throw new Error('Smoke test failed: unexpected version output');
    }
    let versionMatches: boolean;
    try {
      versionMatches = semver.eq(version, expectedVersion);
    } catch {
      versionMatches = false;
    }
    if (!versionMatches) {
      throw new Error(
        'Smoke test failed: CLI version does not match the expected version',
      );
    }
    // The launcher's --version fast path only reads package metadata.
    // ランチャーの --version は高速経路でパッケージのメタデータを読むだけなので（CLI 本体を読み込まない）、
    // ここでは --help を使う。
    const launcher = await spawnAndCapture(
      interpreter,
      [path.join(resolvedInstallDir, 'lib', 'cli-entry.js'), '--help'],
      10_000,
      cwd,
    );
    if (launcher.exitCode !== 0) {
      throw new Error('Smoke test failed: launcher could not load CLI');
    }
    debugLogger.info(`Smoke test passed: ${version}`);
  } finally {
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
    } catch {
      debugLogger.warn('Could not remove the smoke test temporary directory');
    }
  }
}

// Check .deferred marker and .new directory for an in-flight swap from a
// previous Windows update. Called from both acquireLock fast-path and
// slow-path so that a freshly created lock file cannot bypass the check.
// 以前の Windows 更新による入れ替え途中の状態を示す .deferred マーカーと .new ディレクトリを確認する。
// acquireLock の高速経路と低速経路の両方から呼ばれるので、新しく作られたロックファイルでこの確認を
// すり抜けることはできない。
// 【補足】下の pendingSwapError() は、その確認で使うエラーメッセージ（復旧手順付き）を作る関数。
function pendingSwapError(standaloneDir: string): Error {
  return new Error(
    `A previous update left a pending swap at ${standaloneDir}.new. ` +
      'If no qwen-update.bat process is running, remove the pending swap and .qwen-update.lock, then try again.',
  );
}

// Marker-present variant of the pending-swap remedy: on these branches the
// .deferred marker itself is the artifact blocking the update, so the
// remedy must name it — removing only .new and the lock leaves the marker
// in place, and the next update hits the same marker branch again.
// 入れ替え待ちの対処法のうち、マーカーが存在する場合用のもの。この分岐では .deferred マーカー自体が
// 更新を妨げている原因なので、対処法でマーカーを名指ししなければならない。.new とロックだけを消しても
// マーカーが残り、次の更新でも同じマーカーの分岐に当たってしまう。
function deferredMarkerError(standaloneDir: string): Error {
  return new Error(
    `A previous update left a deferred-swap marker at ${standaloneDir}.deferred. ` +
      `If no qwen-update.bat process is running, remove the marker, the pending swap at ${standaloneDir}.new, and .qwen-update.lock, then try again.`,
  );
}

// A bat swap waits at most ~60s for the CLI and launcher to exit before
// moving directories, so a .new directory older than this without a
// .deferred marker cannot belong to a live swap: the bat deletes the marker
// when it exits, and the parent writes the marker right after spawning it —
// only a *fresh* marker-less .new can still be in flight.
// .bat による入れ替えは、ディレクトリを移動する前に CLI とランチャーの終了を最大約 60 秒しか待たない。
// したがって、これより古く .deferred マーカーの無い .new ディレクトリが、稼働中の入れ替えに属している
// ことはありえない。.bat は終了時にマーカーを消し、親プロセスは .bat を起動した直後にマーカーを書くので、
// まだ進行中でありうるのは「新しい」マーカー無しの .new だけである。
const PENDING_SWAP_STALE_MS = 15 * 60 * 1000;

// 【補足】前回の Windows 遅延入れ替えが残した状態を調べ、安全に片付けられるなら片付け、
// そうでなければ（入れ替えが進行中の可能性があれば）例外を投げて今回の更新を止める。判定の流れ:
// 1. .deferred マーカーがある → 中の .bat の PID を読む
//    - 読めない／PID として不正 → 復旧手順付きエラー（fail closed）
//    - PID が確実に消えたと言えない → マーカーが古ければ復旧手順付きエラー、新しければ「少し待て」エラー
//    - PID が確実に消えた → マーカーを削除し、.new は残骸として削除してよいと判断
// 2. .new ディレクトリがある → 1 で .bat の終了を確認済みか、十分古ければ削除。そうでなければエラー
function checkDeferredSwap(standaloneDir: string): void {
  const deferredMarker = `${standaloneDir}.deferred`;
  let swapProvenDead = false;
  if (fs.existsSync(deferredMarker)) {
    let marker: string;
    try {
      marker = fs.readFileSync(deferredMarker, 'utf-8').trim();
    } catch {
      // A marker we cannot read cannot prove the bat is gone (EACCES/EBUSY/
      // EIO) — fail closed rather than deleting a swap that may be live.
      // 読めないマーカーでは .bat が終了したことを証明できない（EACCES/EBUSY/EIO）。
      // 稼働中かもしれない入れ替えを消すのではなく、安全側に倒して失敗させる。
      throw deferredMarkerError(standaloneDir);
    }
    const batPid = parseInt(marker, 10);
    if (!Number.isSafeInteger(batPid) || batPid <= 0 || batPid > 2147483647) {
      // A torn marker is no liveness proof either, and a value that cannot be a
      // PID makes process.kill throw ERR_INVALID_ARG_TYPE instead of answering
      // the liveness question. Send it to the error that carries the removal
      // steps rather than one that tells the user to wait.
      // 壊れた（書きかけの）マーカーも生存の証明にはならず、PID になりえない値だと process.kill が
      // 生存判定に答える代わりに ERR_INVALID_ARG_TYPE を投げる。「待て」と伝えるエラーではなく、
      // 削除手順を含むエラーへ送る。
      throw deferredMarkerError(standaloneDir);
    }
    if (!isProcessProvablyGone(batPid)) {
      // A PID that cannot be proven gone normally means the bat is still
      // swapping — but a hung bat or a reused PID would block every future
      // update forever, so an aged marker escapes to a deferred-marker remedy
      // instead. The parent writes the marker right after spawning the bat and
      // the bat deletes it on exit, so the marker's mtime ages the same way as
      // the marker-less .new check below. The escape must not authorize
      // deleting .new: a stale marker does not prove the swap directory is
      // safe to remove, so swapProvenDead stays false.
      // 終了を証明できない PID は通常 .bat がまだ入れ替え中であることを意味する。しかし .bat がハングしたり
      // PID が再利用されていたりすると今後の更新を永遠に妨げてしまうので、古くなったマーカーは
      // マーカー用の対処法のエラーへ逃がす。親は .bat 起動直後にマーカーを書き、.bat は終了時に消すので、
      // マーカーの mtime は下のマーカー無し .new の確認と同じように古くなっていく。この逃げ道で
      // .new の削除を許可してはならない。古いマーカーは入れ替え用ディレクトリを消してよい証明にならないので、
      // swapProvenDead は false のままにする。
      let markerStale = false;
      try {
        markerStale =
          Date.now() - fs.statSync(deferredMarker).mtimeMs >
          PENDING_SWAP_STALE_MS;
      } catch {
        // unreadable — cannot prove age, keep waiting
        // 読めない — 経過時間を証明できないので待ち続ける
      }
      if (markerStale) {
        // This branch fires precisely when the PID is not provably gone (alive,
        // or held by a process we may not signal), so the guard must stay
        // actionable when a qwen-update.bat really is running (hung bat: end it
        // first); with a reused PID no bat exists and the cleanup applies
        // directly.
        // この分岐は、PID が確実に消えたとは言えない場合（生存している、またはシグナルを送れない
        // プロセスが保持している）にこそ発動する。そのため、qwen-update.bat が本当に動いている場合
        // （ハングした .bat: まずそれを終了させる）にも対処可能な案内でなければならない。PID が再利用されて
        // いる場合は .bat は存在しないので、片付け手順がそのまま当てはまる。
        throw new Error(
          `A previous update left a deferred-swap marker at ${standaloneDir}.deferred. ` +
            `If a qwen-update.bat process is still running, end it first; then remove the marker, the pending swap at ${standaloneDir}.new, and .qwen-update.lock, and try again.`,
        );
      }
      throw new Error(
        'A previous update is still being applied. Please wait a moment and try again.',
      );
    }
    // The bat's PID is confirmed dead, so a leftover .new is residue.
    // .bat の PID が終了済みと確認できたので、残っている .new は残骸である。
    swapProvenDead = true;
    // Bat script has exited (or crashed) — clean up stale marker
    // .bat スクリプトは終了（またはクラッシュ）した — 古いマーカーを片付ける
    try {
      fs.unlinkSync(deferredMarker);
    } catch {
      // already gone
      // 既に消えている
    }
  }

  const pendingDir = `${standaloneDir}.new`;
  if (fs.existsSync(pendingDir)) {
    if (!swapProvenDead) {
      // No marker: normally failed-swap residue (the bat deletes the marker
      // on exit), but the parent spawns the bat BEFORE writing the marker,
      // so a marker-less .new could still be mid-swap right now. Only a
      // provably stale directory is safe to remove.
      // マーカー無し: 通常は失敗した入れ替えの残骸（.bat は終了時にマーカーを消す）。しかし親は
      // マーカーを書く「前に」.bat を起動するので、マーカー無しの .new が今まさに入れ替え中である
      // 可能性がある。確実に古いと言えるディレクトリだけを削除してよい。
      let stale = false;
      try {
        stale =
          Date.now() - fs.statSync(pendingDir).mtimeMs > PENDING_SWAP_STALE_MS;
      } catch {
        // unreadable — fail closed below
        // 読めない — 下で安全側に倒して失敗させる
      }
      if (!stale) {
        throw pendingSwapError(standaloneDir);
      }
    }
    try {
      fs.rmSync(pendingDir, { recursive: true, force: true });
    } catch (err) {
      // Fail closed: continuing would let atomicReplace delete the .old
      // rollback snapshot before its own retry fails with the same error,
      // destroying the recovery route. Surface it as a pending-swap error so
      // acquireLock releases the freshly taken lock on the way out.
      // 安全側に倒して失敗させる: 続行すると、atomicReplace が .old のロールバック用スナップショットを
      // 削除した後で、自身の再試行が同じエラーで失敗し、復旧手段を失ってしまう。pending swap のエラーとして
      // 表面化させることで、acquireLock が取得したばかりのロックを解放してから抜けるようにする。
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `A previous update left a pending swap at ${pendingDir} that could not be removed (${reason}). ` +
          'Remove it and .qwen-update.lock, then try again.',
      );
    }
  }
}

// 【補足】更新処理の排他ロックを取得する（取得できれば true）。ロックファイルには自分の PID を書く。
// 1. 高速経路: flag 'wx'（存在すれば失敗する排他的作成）でロックファイルを作る。成功したら
//    前回の遅延入れ替えの残骸を確認（checkDeferredSwap）。そこで例外なら取得したロックを解放して再送出
// 2. 低速経路: 既存ロックの PID を読み、そのプロセスが生きていれば false（他の更新が進行中）
//    死んでいれば（古いロック）遅延入れ替えを確認した上で、ロックを削除して作り直す
// 【補足】ロックを奪う判定には「保守的でない」isProcessAlive を使う（下の isProcessProvablyGone のコメント参照）。
export function acquireLock(lockPath: string, standaloneDir?: string): boolean {
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
    if (standaloneDir) {
      checkDeferredSwap(standaloneDir);
    }
    return true;
  } catch (fastPathErr) {
    if (
      fastPathErr instanceof Error &&
      (fastPathErr.message.startsWith('A previous update') ||
        fastPathErr.message.includes('pending swap'))
    ) {
      // Lock was acquired but deferred swap check failed — release the lock
      // ロックは取得できたが遅延入れ替えの確認が失敗した — ロックを解放する
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // best-effort
        // ベストエフォート
      }
      throw fastPathErr;
    }

    let pidStr: string;
    try {
      pidStr = fs.readFileSync(lockPath, 'utf-8').trim();
    } catch {
      // lock is held by another live process
      // ロックは別の生存プロセスが保持している
      return false;
    }

    const pid = parseInt(pidStr, 10);
    if (!Number.isNaN(pid) && isProcessAlive(pid)) {
      return false;
    }

    if (standaloneDir) {
      checkDeferredSwap(standaloneDir);
    }

    try {
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  }
}

function releaseLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // already gone
    // 既に消えている
  }
}

// Remove an empty standaloneDir left behind by a failed first-time migration
// (no manifest.json means it was just mkdir'd, never populated). Prevents
// permanently blocking future updates with "exists but is not a standalone install".
// 初回移行（npm 版 → スタンドアロン版）に失敗して残った空の standaloneDir を削除する
// （manifest.json が無いということは、mkdir されただけで中身が入らなかったということ）。
// 「存在するがスタンドアロンのインストールではない」エラーで今後の更新が永久に妨げられるのを防ぐ。
function cleanupEmptyStandaloneDir(standaloneDir: string): void {
  const manifestPath = path.join(standaloneDir, 'manifest.json');
  if (fs.existsSync(standaloneDir) && !fs.existsSync(manifestPath)) {
    fs.rmSync(standaloneDir, { recursive: true, force: true });
  }
}

// 【補足】シェルの rc ファイル（~/.zshrc 等）への PATH 追記の結果。
// blockAdded は今回追記したか（初回移行失敗時のロールバック判定に使う）、error は追記失敗時の理由。
export type ShellPathUpdate = {
  rcFile?: string;
  blockAdded: boolean;
  error?: string;
};

// 【補足】ensureBinWrapper() が作ったもの・状態の記録。wrapperCreated は今回新規作成したか
// （ロールバック時に削除してよいか）、wrapperNeedsAttention は既存ラッパーがこのインストールを
// 指していない等でユーザーの対応が必要か。
export type BinWrapperArtifacts = {
  wrapperPath?: string;
  wrapperCreated: boolean;
  shellPathUpdate?: ShellPathUpdate;
  wrapperNeedsAttention?: boolean;
};

// 【補足】シェルスクリプトや cmd.exe スクリプトにパスを埋め込む際に禁止する文字。
// sh の単一引用符内では NUL と改行だけが危険（' 自体は shellQuoteForSh でエスケープする）。
// cmd.exe は & | < > ^ % ! " ` などが特殊文字として解釈されるため、より広く禁止する。
const UNSAFE_SHELL_CHARS = /[\0\n\r]/;
const UNSAFE_CMD_CHARS = /[&|<>^%!"`\n\r]/;

function assertSafeForSingleQuotedShellPath(p: string, context: string): void {
  if (UNSAFE_SHELL_CHARS.test(p)) {
    throw new Error(
      `${context} contains characters unsafe for shell embedding: ${p}`,
    );
  }
}

// 【補足】sh 用の単一引用符クォート。中の ' は '\'' （引用を閉じ、エスケープした ' を置き、再び開く）に置換する。
function shellQuoteForSh(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function shellQuoteForFish(p: string): string {
  return shellQuoteForSh(p);
}

// 【補足】process.kill(pid, 0) はシグナル 0（実際には何も送らない）で、プロセスの存在確認によく使う手法。
// 例外が出なければ生存。権限不足（EPERM）でも例外になるので false（=死亡扱い）になる点に注意。
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Unlike isProcessAlive, this treats "cannot tell" as "not gone": EPERM means
// the process exists but is not ours to signal (an elevated bat probed from an
// unelevated shell), which is no proof of death. Only ESRCH is. Callers that
// decide whether a lock is stealable keep using isProcessAlive — being
// conservative there would re-block updates forever. This is for the one gate
// that authorizes deleting a staged install.
// isProcessAlive と違い、こちらは「判断できない」を「消えていない」として扱う: EPERM はプロセスは存在するが
// シグナルを送る権限がない（昇格していないシェルから、管理者権限で動く .bat を調べた場合など）ことを意味し、
// 終了の証明にはならない。証明になるのは ESRCH（そのようなプロセスは無い）だけである。ロックを奪えるかを
// 判断する呼び出し元は isProcessAlive を使い続ける — そこで保守的にすると更新が永遠に妨げられてしまう。
// こちらは、展開済みのインストールの削除を許可する唯一のゲートのためのもの。
function isProcessProvablyGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// 【補足】既存インストール（standaloneDir）を新しいもの（newDir）と入れ替える。旧版は `<dir>.old` に残す。
// 戻り値 'done' は即時完了（Unix）、'deferred' は CLI 終了後に .bat が入れ替える予約済み（Windows）。
// Windows では実行中の node.exe 等がファイルをロックしているため、自分自身のディレクトリを
// その場で移動できない。そこで .new に置いて、終了を待つ .bat を切り離して（detached）起動する。
function atomicReplace(
  standaloneDir: string,
  newDir: string,
  lockPath: string,
): 'done' | 'deferred' {
  const oldDir = `${standaloneDir}.old`;
  const pendingDir = `${standaloneDir}.new`;

  if (fs.existsSync(oldDir)) {
    fs.rmSync(oldDir, { recursive: true, force: true });
  }

  if (os.platform() === 'win32') {
    // On Windows, the running node.exe holds file locks. Stage the new dir
    // as a sibling, then spawn a helper script that waits for this process
    // to exit before completing the swap.
    // Validate paths BEFORE any filesystem mutations
    //
    // 日本語
    // Windows では実行中の node.exe がファイルロックを保持している。新しいディレクトリを兄弟ディレクトリとして
    // 配置し、このプロセスの終了を待ってから入れ替えを完了するヘルパースクリプトを起動する。
    // ファイルシステムを変更する「前に」パスを検証する（.bat に埋め込むため、危険な文字を含むと
    // コマンド注入になりうる）。
    if (
      UNSAFE_CMD_CHARS.test(standaloneDir) ||
      UNSAFE_CMD_CHARS.test(oldDir) ||
      UNSAFE_CMD_CHARS.test(pendingDir)
    ) {
      throw new Error(
        'Installation path contains characters unsafe for deferred update script',
      );
    }
    if (fs.existsSync(pendingDir)) {
      fs.rmSync(pendingDir, { recursive: true, force: true });
    }
    fs.renameSync(newDir, pendingDir);

    const lockFile = lockPath;
    const deferredMarker = `${standaloneDir}.deferred`;
    const logFile = path.join(path.dirname(standaloneDir), 'qwen-update.log');
    // Bat script runs detached after Node exits. It must:
    // 1. Wait for the CLI and its launcher to release file locks (<= 30s).
    // 2. Run both moves with errorlevel checks; if move #2 fails, roll back
    //    move #1 so the user is never left without a working install.
    // 3. Log success/failure to qwen-update.log for post-mortem (the bat
    //    runs with stdio:ignore — the log is the only diagnostic surface).
    // 4. Delete the .deferred marker so future `qwen update` calls know the
    //    swap is complete (the lock file alone is insufficient because
    //    acquireLock falls through when the Node PID is dead).
    //
    // 日本語
    // .bat スクリプトは Node の終了後に切り離されて動く。次のことをしなければならない:
    // 1. CLI とそのランチャーがファイルロックを解放するのを待つ（各 30 秒以内）。
    // 2. 2 回の move をそれぞれ errorlevel 確認付きで実行する。2 回目の move が失敗したら 1 回目を
    //    巻き戻し、ユーザーが動くインストールを失うことが決してないようにする。
    // 3. 成功／失敗を qwen-update.log に記録して事後調査できるようにする（.bat は stdio:ignore で
    //    動くため、ログが唯一の診断手段）。
    // 4. .deferred マーカーを削除し、今後の `qwen update` が入れ替え完了を知れるようにする
    //    （Node の PID が終了していると acquireLock はロックを素通りするので、ロックファイルだけでは不十分）。
    // 【補足】QWEN_CODE_LAUNCHER_PID（ランチャーの PID）が数字のときだけ、その終了待ちのループも追加する。
    // 最後の `del "%~f0"` は .bat 自身を削除する定型句。
    const script = [
      '@echo off',
      'set /a TRIES=0',
      ':wait',
      'set /a TRIES+=1',
      'if %TRIES% GTR 30 goto proceed',
      `tasklist /FI "PID eq ${process.pid}" 2>nul | find "${process.pid}" >nul && (timeout /t 1 >nul & goto wait)`,
      ...(process.env['QWEN_CODE_LAUNCHER_PID']?.match(/^\d+$/)
        ? [
            'set /a LAUNCHER_TRIES=0',
            ':wait_launcher',
            'set /a LAUNCHER_TRIES+=1',
            'if %LAUNCHER_TRIES% GTR 30 goto proceed',
            `tasklist /FI "PID eq ${process.env['QWEN_CODE_LAUNCHER_PID']}" 2>nul | find "${process.env['QWEN_CODE_LAUNCHER_PID']}" >nul && (timeout /t 1 >nul & goto wait_launcher)`,
          ]
        : []),
      ':proceed',
      `echo [%DATE% %TIME%] starting swap >> "${logFile}"`,
      `move /Y "${standaloneDir}" "${oldDir}"`,
      'if errorlevel 1 goto move1_failed',
      `move /Y "${pendingDir}" "${standaloneDir}"`,
      'if errorlevel 1 goto move2_failed',
      `echo [%DATE% %TIME%] swap completed >> "${logFile}"`,
      'goto cleanup',
      ':move1_failed',
      `echo [%DATE% %TIME%] ERROR: failed to rename install to .old (errorlevel %errorlevel%) >> "${logFile}"`,
      'goto cleanup',
      ':move2_failed',
      `echo [%DATE% %TIME%] ERROR: failed to promote .new; rolling back >> "${logFile}"`,
      `move /Y "${oldDir}" "${standaloneDir}"`,
      'if errorlevel 1 (',
      `  echo [%DATE% %TIME%] CRITICAL: rollback also failed; manual recovery: move "${oldDir}" "${standaloneDir}" >> "${logFile}"`,
      ') else (',
      `  echo [%DATE% %TIME%] rollback succeeded >> "${logFile}"`,
      ')',
      ':cleanup',
      `del /F /Q "${deferredMarker}" 2>nul`,
      `del /F /Q "${lockFile}" 2>nul`,
      `del "%~f0"`,
    ].join('\r\n');
    const scriptPath = path.join(
      path.dirname(standaloneDir),
      'qwen-update.bat',
    );
    fs.writeFileSync(scriptPath, script);
    const child = spawn('cmd.exe', ['/c', scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (err) => {
      debugLogger.warn('Deferred bat script failed to spawn:', err);
    });
    child.unref();
    if (!child.pid) {
      throw new Error(
        'Failed to spawn deferred update script. Update was not applied.',
      );
    }
    // Write .deferred marker with the bat script PID so future `qwen update`
    // calls can detect the in-flight swap via isProcessProvablyGone(batPid).
    // acquireLock checks this marker before allowing lock theft.
    // .bat スクリプトの PID を書いた .deferred マーカーを作り、今後の `qwen update` が
    // isProcessProvablyGone(batPid) で進行中の入れ替えを検出できるようにする。
    // acquireLock はロックを奪うことを許す前にこのマーカーを確認する。
    fs.writeFileSync(deferredMarker, String(child.pid));
    return 'deferred';
  } else {
    // Unix: rename is atomic on same filesystem. newDir is a sibling of
    // standaloneDir (same parent), so EXDEV won't happen.
    // Unix: 同じファイルシステム上の rename はアトミック。newDir は standaloneDir の兄弟（同じ親）なので、
    // EXDEV（デバイスをまたぐ rename の失敗）は起きない。
    fs.renameSync(standaloneDir, oldDir);
    try {
      fs.renameSync(newDir, standaloneDir);
    } catch (promoteErr) {
      // Recovery rename can also fail (e.g. FS hiccup, oldDir grabbed by
      // another process). Surface BOTH errors with manual-recovery steps so
      // the user is never silently left with a missing install.
      // 復旧の rename も失敗しうる（ファイルシステムの一時的な不調、別プロセスが oldDir を掴んだ等）。
      // 両方のエラーを手動復旧手順とともに表面化させ、ユーザーがインストールを失ったまま
      // 気づかない状況を決して作らない。
      try {
        fs.renameSync(oldDir, standaloneDir);
      } catch (rollbackErr) {
        const detail =
          `Standalone update failed AND rollback failed.\n` +
          `Original error: ${(promoteErr as Error).message}\n` +
          `Rollback error: ${(rollbackErr as Error).message}\n` +
          `Manual recovery: mv "${oldDir}" "${standaloneDir}"`;
        throw new Error(detail);
      }
      throw promoteErr;
    }
    // Keep .old for rollback instead of deleting immediately
    // .old はすぐ削除せず、ロールバック用に残しておく
    return 'done';
  }
}

/**
 * Ensures ~/.local/bin/qwen exists and points to the standalone install.
 * Required for npm→standalone migration so the new binary is on PATH.
 *
 * 日本語
 * ~/.local/bin/qwen が存在し、スタンドアロンのインストールを指すようにする。
 * npm 版 → スタンドアロン版の移行時に、新しいバイナリを PATH 上に置くために必要。
 * 【補足】ラッパーの内容は、ランチャー（launcher）が同梱されていればそれを呼ぶだけ、無ければ
 * インタプリタでエントリーポイントを直接起動する（Bun 版は既定で OpenTUI レンダラーを使う）。
 * 既存のラッパーは原則上書きせず（flag 'wx'）、このインストールを指しているかを確認する
 * （ランチャーを含まないアーカイブの場合のみ refreshLauncherlessWrapper で書き換える）。
 * Unix では加えてシェルの rc ファイルに PATH を追記する（ensurePathInShellRc）。
 */
export function ensureBinWrapper(
  standaloneDir: string,
  target: string,
  runtime: JsRuntime = 'node',
): BinWrapperArtifacts {
  const binDir = path.join(path.dirname(standaloneDir), '..', 'bin');
  const artifacts: BinWrapperArtifacts = { wrapperCreated: false };
  const { launcher, interpreter, entryPoint } = standaloneRuntimePaths(
    standaloneDir,
    target,
    runtime,
  );
  const hasLauncher = fs.existsSync(launcher);

  try {
    fs.mkdirSync(binDir, { recursive: true });
    if (target.startsWith('win')) {
      if (UNSAFE_CMD_CHARS.test(standaloneDir)) {
        throw new Error(
          'standaloneDir contains characters unsafe for cmd.exe wrapper',
        );
      }
      const wrapperPath = path.join(binDir, 'qwen.cmd');
      artifacts.wrapperPath = wrapperPath;
      const content = hasLauncher
        ? `@echo off\r\ncall "${launcher}" %*\r\n`
        : `@echo off\r\nsetlocal\r\n` +
          `set "QWEN_CODE_LAUNCHER_PATH=${wrapperPath}"\r\n` +
          `${runtime === 'bun' ? 'if not defined QWEN_TUI_RENDERER set "QWEN_TUI_RENDERER=opentui"\r\n' : ''}` +
          `"${interpreter}" "${entryPoint}" %*\r\nexit /b %ERRORLEVEL%\r\n`;
      try {
        fs.writeFileSync(wrapperPath, content, { flag: 'wx' });
        artifacts.wrapperCreated = true;
      } catch (err) {
        if (!isAlreadyExistsError(err)) {
          throw err;
        }
        artifacts.wrapperNeedsAttention = !existingWrapperMatches(
          wrapperPath,
          standaloneDir,
        );
        if (!artifacts.wrapperNeedsAttention && !hasLauncher) {
          artifacts.wrapperNeedsAttention = !refreshLauncherlessWrapper(
            wrapperPath,
            content,
          );
        }
      }
    } else {
      assertSafeForSingleQuotedShellPath(standaloneDir, 'standaloneDir');
      const wrapperPath = path.join(binDir, 'qwen');
      artifacts.wrapperPath = wrapperPath;
      // Match install-qwen-standalone.sh's write_unix_wrapper and the
      // archive's writeShims: /usr/bin/env sh, single-quoted paths.
      // install-qwen-standalone.sh の write_unix_wrapper や、アーカイブの writeShims と形式を揃える:
      // /usr/bin/env sh を使い、パスは単一引用符で囲む。
      const rendererDefault =
        runtime === 'bun'
          ? 'export QWEN_TUI_RENDERER="${QWEN_TUI_RENDERER:-opentui}"\n'
          : '';
      const content = hasLauncher
        ? `#!/usr/bin/env sh\nexec ${shellQuoteForSh(launcher)} "$@"\n`
        : `#!/usr/bin/env sh\n${rendererDefault}` +
          `QWEN_CODE_LAUNCHER_PATH=${shellQuoteForSh(wrapperPath)} ` +
          `exec ${shellQuoteForSh(interpreter)} ${shellQuoteForSh(entryPoint)} "$@"\n`;
      try {
        fs.writeFileSync(wrapperPath, content, { mode: 0o755, flag: 'wx' });
        artifacts.wrapperCreated = true;
      } catch (err) {
        if (!isAlreadyExistsError(err)) {
          throw err;
        }
        artifacts.wrapperNeedsAttention = !existingWrapperMatches(
          wrapperPath,
          standaloneDir,
        );
        if (!artifacts.wrapperNeedsAttention && !hasLauncher) {
          artifacts.wrapperNeedsAttention = !refreshLauncherlessWrapper(
            wrapperPath,
            content,
          );
        }
      }
      artifacts.shellPathUpdate = ensurePathInShellRc(binDir);
    }
    return artifacts;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to create bin wrapper: ${detail}`);
  }
}

/**
 * Rewrites an existing wrapper that targets the launcher an activated archive
 * no longer ships, so the install stays launchable. Symlinks are left alone.
 *
 * 日本語
 * 有効化したアーカイブにもう含まれていないランチャーを指している既存ラッパーを書き換え、
 * インストールを起動可能な状態に保つ。シンボリックリンクには手を付けない。
 */
function refreshLauncherlessWrapper(
  wrapperPath: string,
  content: string,
): boolean {
  try {
    if (fs.lstatSync(wrapperPath).isSymbolicLink()) {
      return false;
    }
    fs.writeFileSync(wrapperPath, content, { mode: 0o755 });
    return true;
  } catch (err) {
    debugLogger.warn('Failed to refresh bin wrapper:', err);
    return false;
  }
}

// 【補足】既存ラッパーの中身に standaloneDir のパスが含まれていれば「このインストールを指している」とみなす。
function existingWrapperMatches(
  wrapperPath: string,
  standaloneDir: string,
): boolean {
  try {
    return fs.readFileSync(wrapperPath, 'utf-8').includes(standaloneDir);
  } catch {
    return false;
  }
}

/**
 * Appends binDir to the user's shell rc file if not already present.
 * Mirrors the logic in install-qwen-standalone.sh maybe_update_shell_path.
 *
 * 日本語
 * binDir がまだ含まれていなければ、ユーザーのシェルの rc ファイルに追記する。
 * install-qwen-standalone.sh の maybe_update_shell_path と同じロジック。
 * 【補足】対象は $SHELL が zsh / bash / fish の場合のみ。それ以外のシェルでは何もしない。
 */
export function ensurePathInShellRc(binDir: string): ShellPathUpdate {
  assertSafeForSingleQuotedShellPath(binDir, 'binDir');

  const shell = process.env['SHELL'] || '';
  let rcFile: string | null = null;
  const home = process.env['HOME'] || os.homedir();

  if (shell.endsWith('/zsh')) {
    rcFile = path.join(home, '.zshrc');
  } else if (shell.endsWith('/bash')) {
    const bashrc = path.join(home, '.bashrc');
    const profile = path.join(home, '.bash_profile');
    // Match install-qwen-standalone.sh's maybe_update_shell_path logic:
    // prefer .bashrc when it exists, otherwise fall back to .bash_profile,
    // and create .bashrc if neither file exists.
    // install-qwen-standalone.sh の maybe_update_shell_path と同じ判定: .bashrc があればそれを優先し、
    // 無ければ .bash_profile、どちらも無ければ .bashrc を作る。
    if (fs.existsSync(bashrc)) {
      rcFile = bashrc;
    } else if (fs.existsSync(profile)) {
      rcFile = profile;
    } else {
      rcFile = bashrc;
    }
  } else if (shell.endsWith('/fish')) {
    rcFile = path.join(home, '.config', 'fish', 'config.fish');
  }

  if (!rcFile) return { blockAdded: false };

  try {
    const content = fs.existsSync(rcFile)
      ? fs.readFileSync(rcFile, 'utf-8')
      : '';
    // Use begin/end block markers matching install-qwen-standalone.sh's
    // maybe_update_shell_path, so the update codepath is idempotent with the
    // install script and does not produce duplicate PATH entries.
    // install-qwen-standalone.sh の maybe_update_shell_path と同じ開始／終了マーカーを使うことで、
    // 更新時の処理がインストールスクリプトと冪等（何度実行しても同じ結果）になり、PATH の重複追記が起きない。
    // 【補足】古いインストーラーのマーカー（legacyMarker）がある場合も追記済みとみなす。
    const beginMarker = '# Qwen Code PATH block begin';
    const endMarker = '# Qwen Code PATH block end';
    const legacyMarker = '# Added by Qwen Code standalone installer';
    if (content.includes(beginMarker) && content.includes(endMarker)) {
      return { rcFile, blockAdded: false };
    }
    if (content.includes(legacyMarker)) return { rcFile, blockAdded: false };

    const exportLine = shell.endsWith('/fish')
      ? `set -gx PATH ${shellQuoteForFish(binDir)} $PATH`
      : `export PATH=${shellQuoteForSh(binDir)}:$PATH`;

    const block = `\n${beginMarker}\n${exportLine}\n${endMarker}\n`;
    fs.mkdirSync(path.dirname(rcFile), { recursive: true });
    fs.appendFileSync(rcFile, block);
    debugLogger.info(`Added ${binDir} to ${rcFile}`);
    return { rcFile, blockAdded: true };
  } catch (err) {
    debugLogger.debug('Failed to update shell rc:', err);
    return {
      rcFile,
      blockAdded: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// 【補足】ラッパーや PATH 設定に問題があれば、updateEventEmitter の 'update-info' イベントで
// UI に通知する（更新自体は成功しているので、エラーではなく情報として伝える）。
function surfaceBinWrapperWarnings(artifacts?: BinWrapperArtifacts): void {
  if (!artifacts) return;
  if (artifacts.wrapperNeedsAttention && artifacts.wrapperPath) {
    const message =
      `Update completed, but the existing wrapper at ${artifacts.wrapperPath} ` +
      'does not point to this standalone installation.';
    debugLogger.warn(message);
    updateEventEmitter.emit('update-info', { message });
  }
  if (artifacts.shellPathUpdate?.error && artifacts.shellPathUpdate.rcFile) {
    const message =
      `Update completed, but ${artifacts.shellPathUpdate.rcFile} could not be updated. ` +
      'Add ~/.local/bin to PATH manually.';
    debugLogger.warn(message);
    updateEventEmitter.emit('update-info', { message });
  }
}

// 【補足】rc ファイルから Qwen Code の PATH ブロック（開始〜終了マーカー）を取り除く。初回移行失敗時の後始末用。
// 正規表現の `(?:.|\n)*?` は改行を含む任意文字列への最短一致。
function cleanupShellPathBlock(rcFile: string): void {
  try {
    if (!fs.existsSync(rcFile)) return;
    const content = fs.readFileSync(rcFile, 'utf-8');
    const blockPattern =
      /\n?# Qwen Code PATH block begin\n(?:.|\n)*?\n# Qwen Code PATH block end\n?/;
    const nextContent = content.replace(blockPattern, '');
    if (nextContent !== content) {
      fs.writeFileSync(rcFile, nextContent);
    }
  } catch (err) {
    debugLogger.debug('Failed to roll back shell rc PATH block:', err);
  }
}

// 【補足】初回移行に失敗したとき、今回新しく作ったラッパーと PATH ブロックだけを削除する
// （元から存在したものには触れない）。
export function cleanupFirstTimeMigrationArtifacts(
  artifacts?: BinWrapperArtifacts,
): void {
  if (!artifacts) return;
  if (artifacts.wrapperCreated && artifacts.wrapperPath) {
    try {
      fs.unlinkSync(artifacts.wrapperPath);
    } catch (err) {
      debugLogger.debug('Failed to roll back bin wrapper:', err);
    }
  }
  if (
    artifacts.shellPathUpdate?.blockAdded &&
    artifacts.shellPathUpdate.rcFile
  ) {
    cleanupShellPathBlock(artifacts.shellPathUpdate.rcFile);
  }
}

/**
 * Detect the current platform target string for standalone archives.
 * （スタンドアロンのアーカイブ用に、現在のプラットフォームのターゲット文字列を判定する）
 */
function detectTarget(): string {
  const platform = os.platform();
  const arch = os.arch();
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  }
  if (platform === 'win32') return 'win-x64';
  if (platform === 'linux') {
    if (arch === 'arm64') return 'linux-arm64';
    if (arch === 'x64') return 'linux-x64';
  }
  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}

// 【補足】インストール済みの manifest.json から、更新対象のターゲット・ランタイム・現在のバージョンを読む。
// - manifest がある: 内容を検証して使う（壊れていれば復旧方法を案内する例外）
// - manifest が無いがディレクトリはある: Qwen 管理外のディレクトリなので上書きを拒否
// - ディレクトリも無い: npm 版からの初回移行（isFirstTimeMigration = true）
function standaloneUpdateTarget(standaloneDir: string): {
  target: string;
  runtime: JsRuntime;
  version?: string;
  isFirstTimeMigration: boolean;
} {
  let target: string;
  let runtime: JsRuntime = 'node';
  let version: string | undefined;
  let isFirstTimeMigration = false;
  const manifestPath = path.join(standaloneDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const invalidManifestMessage =
      `Invalid installed standalone manifest at ${manifestPath}. ` +
      "Restore this installation's manifest from a known-good backup, or " +
      'reinstall the same runtime flavor in a new directory. ' +
      'Keep the current installation and backup until recovery is verified.';
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    } catch {
      throw new Error(invalidManifestMessage);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(invalidManifestMessage);
    }
    const manifest = parsed as {
      target?: string;
      runtime?: unknown;
      version?: string;
    };
    if (
      manifest.runtime !== undefined &&
      manifest.runtime !== 'node' &&
      manifest.runtime !== 'bun'
    ) {
      throw new Error('Unknown standalone runtime');
    }
    runtime = manifest.runtime ?? 'node';
    target = manifest.target ?? detectTarget();
    version = manifest.version;
  } else if (fs.existsSync(standaloneDir)) {
    // Directory exists but has no manifest — not a managed Qwen install.
    // Refuse to overwrite to avoid data loss.
    // ディレクトリはあるが manifest が無い — Qwen が管理するインストールではない。
    // データ消失を避けるため上書きを拒否する。
    throw new Error(
      `${standaloneDir} exists but is not a Qwen Code standalone install. Remove it manually to proceed.`,
    );
  } else {
    // First-time migration from npm — directory will be created after lock
    // npm 版からの初回移行 — ディレクトリはロック取得後に作られる
    target = detectTarget();
    isFirstTimeMigration = true;
  }
  validateTarget(target);
  return { target, runtime, version, isFirstTimeMigration };
}

// 【補足】ディレクトリの同一性（デバイス番号・inode 番号・作成時刻）を取得する。
// prepareStandaloneUpdate() でダウンロード前に記録し、適用直前に比較して、ダウンロード中に
// インストールが別物へ置き換わっていないか（別プロセスの更新・再インストール等）を検出する。
function standaloneDirectoryIdentity(standaloneDir: string) {
  if (!fs.existsSync(standaloneDir)) return undefined;
  const { dev, ino, birthtimeMs } = fs.statSync(standaloneDir);
  return { dev, ino, birthtimeMs };
}

// 【補足】ダウンロード・展開したアーカイブの manifest.json を検証して、ターゲット・ランタイム・バージョンを返す。
// パッケージ名が正しいこと、バージョンが具体的な semver であること、ターゲットが明示されていることを要求する。
function downloadedStandaloneManifest(standaloneDir: string) {
  const manifest: unknown = JSON.parse(
    fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
  );
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Invalid downloaded standalone manifest');
  }
  const { name, version, target, runtime } = manifest as Record<
    string,
    unknown
  >;
  if (
    name !== '@qwen-code/qwen-code' ||
    typeof version !== 'string' ||
    !isConcreteVersion(version)
  ) {
    throw new Error('Invalid downloaded standalone name or version');
  }
  if (typeof target !== 'string') {
    throw new Error(
      'Downloaded standalone manifest requires an explicit target',
    );
  }
  validateTarget(target);
  // Archives published before v0.23.0 predate the runtime field; the
  // installed-manifest reader already defaults them to the node flavor.
  // v0.23.0 より前に公開されたアーカイブには runtime フィールドが無い。インストール済み manifest の
  // 読み取り側も既にそれらを node 版として扱っている。
  const resolvedRuntime = runtime === undefined ? 'node' : runtime;
  if (resolvedRuntime !== 'node' && resolvedRuntime !== 'bun') {
    throw new Error('Downloaded standalone manifest requires a valid runtime');
  }
  return { target, runtime: resolvedRuntime, version };
}

// 【補足】更新を 2 段階（準備 → 有効化）に分けるための API。ダウンロードとチェックサム検証だけを先に済ませ、
// 実際の入れ替え（activate）は呼び出し側の都合のよいタイミング（例: 再起動直前）で行えるようにする。
// 主な呼び出し元: serve/routes/daemon-update.ts（デーモンの更新ルート。動的 import で読み込む）。
// 一時ディレクトリは activate 完了時・cleanup 呼び出し時・プロセス終了時（process.on('exit')）のいずれかで消す。
export async function prepareStandaloneUpdate(
  standaloneDir: string,
  newVersion: string,
): Promise<{
  activate(): Promise<'done' | 'deferred'>;
  cleanup(): void;
}> {
  const versionPath = normalizeVersion(newVersion);
  const baseUrl = resolveUpdateBaseUrl();
  const { target, runtime, version } = standaloneUpdateTarget(standaloneDir);
  const identity = standaloneDirectoryIdentity(standaloneDir);
  const filename = archiveFilename(target, runtime);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-update-'));
  const cleanup = () => {
    process.off('exit', cleanup);
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      // The process may exit with the archive stream still open on Windows.
      // Windows ではアーカイブのストリームが開いたままプロセスが終了することがある（その場合削除に失敗する）。
    }
  };
  process.on('exit', cleanup);
  try {
    const archiveHash = await downloadToFile(
      versionPath,
      filename,
      path.join(directory, filename),
      baseUrl,
    );
    await verifyChecksum(archiveHash, filename, versionPath, baseUrl);
    return {
      async activate() {
        try {
          return await applyStandaloneUpdate(standaloneDir, newVersion, {
            directory,
            target,
            runtime,
            version,
            identity,
          });
        } finally {
          cleanup();
        }
      },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// 【補足】ダウンロードから入れ替えまでを一度に行う API。ui/handleAutoUpdate.ts（自動更新）、
// ui/commands/update-command.ts（/update）、ui/update-relaunch.ts、commands/update.ts（qwen update）から呼ばれる。
export async function performStandaloneUpdate(
  standaloneDir: string,
  newVersion: string,
): Promise<'done' | 'deferred'> {
  return applyStandaloneUpdate(standaloneDir, newVersion);
}

// 【補足】更新の本体。preparedArchive があれば（prepareStandaloneUpdate 経由）ダウンロード済みのものを使い、
// 無ければここでダウンロードと検証を行う。手順:
// ロック取得 → （準備済みなら、ダウンロード中にインストールが変わっていないか確認）→ ダウンロード・検証 →
// 展開 → manifest とレイアウトの検証 → スモークテスト → 入れ替え → ロールバック情報の記録 →
// ラッパーと PATH の確保。失敗時は .new や初回移行の残骸を片付け、finally でロックと一時ディレクトリを解放する。
async function applyStandaloneUpdate(
  standaloneDir: string,
  newVersion: string,
  preparedArchive?: {
    directory: string;
    target: string;
    runtime: JsRuntime;
    version?: string;
    identity: ReturnType<typeof standaloneDirectoryIdentity>;
  },
): Promise<'done' | 'deferred'> {
  const versionPath = normalizeVersion(newVersion);
  const baseUrl = preparedArchive ? undefined : resolveUpdateBaseUrl();
  const { target, runtime, isFirstTimeMigration } =
    standaloneUpdateTarget(standaloneDir);
  const filename = archiveFilename(target, runtime);
  const parentDir = path.dirname(standaloneDir);

  // Ensure the parent directory exists so the lock file can be created.
  // On first-time migration, standaloneDir (and its parent) may not exist yet.
  // ロックファイルを作れるよう、親ディレクトリの存在を保証する。
  // 初回移行時は standaloneDir（とその親）がまだ存在しない可能性がある。
  fs.mkdirSync(parentDir, { recursive: true });

  // Use a lockfile (+ .deferred marker on Windows) to prevent concurrent
  // updates. Acquire lock BEFORE creating standaloneDir to prevent a
  // concurrent process from seeing the empty directory and throwing a
  // misleading error.
  // 同時更新を防ぐためにロックファイル（Windows では加えて .deferred マーカー）を使う。
  // standaloneDir を作る「前に」ロックを取得し、並行する別プロセスが空のディレクトリを見て
  // 誤解を招くエラーを投げるのを防ぐ。
  const lockPath = path.join(parentDir, '.qwen-update.lock');
  if (!acquireLock(lockPath, standaloneDir)) {
    throw new Error('Another update is already in progress');
  }

  // Download to a temp dir in os.tmpdir(), then extract to a sibling dir
  // of standaloneDir to avoid EXDEV (cross-device rename).
  // extractDir uses mkdtempSync (random suffix) to prevent symlink
  // pre-creation attacks on predictable directory names.
  // os.tmpdir() の一時ディレクトリにダウンロードし、standaloneDir の兄弟ディレクトリに展開して
  // EXDEV（デバイスをまたぐ rename）を避ける。extractDir は mkdtempSync（ランダムな接尾辞）で作り、
  // 予測可能なディレクトリ名に対するシンボリックリンクの事前作成攻撃を防ぐ。
  const tempDir =
    preparedArchive?.directory ??
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-code-update-'));
  let extractDir: string;
  let updateResult: 'done' | 'deferred' | undefined;
  let migrationArtifacts: BinWrapperArtifacts | undefined;
  try {
    extractDir = fs.mkdtempSync(path.join(parentDir, '.qwen-code-update-'));
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    releaseLock(lockPath);
    throw err;
  }

  try {
    // 【補足】準備済みアーカイブを使う場合の整合性確認。ターゲット・ランタイムが変わっていれば中止、
    // 既に同じか新しいバージョンが入っていれば（別経路で更新済み）何もせず 'done'、
    // バージョンやディレクトリの同一性が変わっていれば中止する。
    if (preparedArchive) {
      const installed = standaloneUpdateTarget(standaloneDir);
      if (
        installed.target !== preparedArchive.target ||
        installed.runtime !== preparedArchive.runtime
      ) {
        throw new Error('The standalone installation changed during download');
      }
      if (
        installed.version &&
        semver.valid(installed.version) &&
        semver.gte(installed.version, newVersion)
      ) {
        return 'done';
      }
      const identity = standaloneDirectoryIdentity(standaloneDir);
      if (
        installed.version !== preparedArchive.version ||
        identity?.dev !== preparedArchive.identity?.dev ||
        identity?.ino !== preparedArchive.identity?.ino ||
        identity?.birthtimeMs !== preparedArchive.identity?.birthtimeMs
      ) {
        throw new Error('The standalone installation changed during download');
      }
    }
    if (isFirstTimeMigration) {
      fs.mkdirSync(standaloneDir, { recursive: true });
    }
    const archivePath = path.join(tempDir, filename);
    if (!preparedArchive) {
      debugLogger.info(`Downloading ${filename} (${versionPath})...`);
      updateEventEmitter.emit('update-info', {
        message: t('Downloading update...'),
      });
      const archiveHash = await downloadToFile(
        versionPath,
        filename,
        archivePath,
        baseUrl,
      );

      debugLogger.info('Verifying checksum...');
      await verifyChecksum(archiveHash, filename, versionPath, baseUrl);
    }

    debugLogger.info('Extracting archive...');
    await extractArchive(archivePath, extractDir, target);

    const newInstallDir = path.join(extractDir, 'qwen-code');
    if (!fs.existsSync(path.join(newInstallDir, 'manifest.json'))) {
      throw new Error(
        'Extracted archive does not contain expected qwen-code directory',
      );
    }

    const extracted = downloadedStandaloneManifest(newInstallDir);
    if (
      extracted.target !== target ||
      extracted.runtime !== runtime ||
      !semver.eq(extracted.version, newVersion)
    ) {
      throw new Error(
        'Downloaded archive does not match the expected target, runtime and version',
      );
    }
    if (!hasStandaloneArchiveLayout(newInstallDir, target, runtime)) {
      throw new Error(
        'Downloaded archive is missing the standalone executable layout (bundled runtime and lib/cli-entry.js)',
      );
    }
    debugLogger.info('Running smoke test...');
    await smokeTest(newInstallDir, target, runtime, newVersion);

    debugLogger.info('Replacing installation...');
    updateResult = atomicReplace(standaloneDir, newInstallDir, lockPath);

    // Write rollback metadata so /doctor rollback knows what version is preserved.
    // For first-time migrations, the .old dir is the empty seed directory —
    // remove it since there is no meaningful version to roll back to.
    // /doctor のロールバックがどのバージョンが保存されているか分かるよう、ロールバック用メタデータを書く。
    // 初回移行の場合、.old は空の種ディレクトリなので、戻る意味のあるバージョンが無いため削除する。
    const oldDir = `${standaloneDir}.old`;
    if (fs.existsSync(oldDir)) {
      if (isFirstTimeMigration) {
        fs.rmSync(oldDir, { recursive: true, force: true });
      } else {
        try {
          const oldManifestPath = path.join(oldDir, 'manifest.json');
          let oldVersion = 'unknown';
          if (fs.existsSync(oldManifestPath)) {
            const oldManifest = JSON.parse(
              fs.readFileSync(oldManifestPath, 'utf-8'),
            ) as { version?: string };
            oldVersion = oldManifest.version || 'unknown';
          }
          const rollbackInfo = {
            preservedVersion: oldVersion,
            updatedTo: versionPath,
            timestamp: new Date().toISOString(),
            reason: 'auto-update',
          };
          fs.writeFileSync(
            path.join(oldDir, '.qwen-rollback-info.json'),
            JSON.stringify(rollbackInfo, null, 2),
          );
        } catch {
          // Non-critical — rollback still works without metadata
          // 致命的ではない — メタデータが無くてもロールバックは動く
        }
      }
    }

    try {
      migrationArtifacts = ensureBinWrapper(standaloneDir, target, runtime);
      surfaceBinWrapperWarnings(migrationArtifacts);
    } catch (wrapperErr) {
      debugLogger.warn('Failed to refresh bin wrapper:', wrapperErr);
      updateEventEmitter.emit('update-info', {
        message: isFirstTimeMigration
          ? 'Update installed, but the PATH wrapper could not be created. ' +
            'Add the standalone bin directory to your PATH manually, or re-run the update.'
          : 'Update completed, but the PATH wrapper could not be refreshed. ' +
            'The existing installation remains usable.',
      });
    }

    debugLogger.info('Standalone update complete.');
    return updateResult;
  } catch (err) {
    const pendingDir = `${standaloneDir}.new`;
    if (updateResult !== 'deferred' && fs.existsSync(pendingDir)) {
      fs.rmSync(pendingDir, { recursive: true, force: true });
    }
    cleanupEmptyStandaloneDir(standaloneDir);
    if (isFirstTimeMigration) {
      cleanupFirstTimeMigrationArtifacts(migrationArtifacts);
    }
    throw err;
  } finally {
    // Only keep the lock alive when the bat script was spawned (deferred).
    // On failure or on Unix, release immediately.
    // ロックを保持し続けるのは .bat スクリプトを起動した場合（deferred）だけ。
    // 失敗時や Unix ではすぐに解放する。
    // 【補足】deferred の場合は .bat が入れ替え完了後にロックファイルを削除する。
    if (updateResult !== 'deferred') {
      releaseLock(lockPath);
      // Clean up .deferred marker if a previous run's bat script exited
      // without removing it (e.g. crash). The current run's marker was
      // never created (non-deferred path), so this is always safe.
      // 前回の .bat がマーカーを消さずに終了した（クラッシュ等）場合に備え、.deferred マーカーを片付ける。
      // 今回の実行ではマーカーは作られていない（deferred 以外の経路）ので、これは常に安全である。
      const deferredMarker = `${standaloneDir}.deferred`;
      if (fs.existsSync(deferredMarker)) {
        try {
          fs.unlinkSync(deferredMarker);
        } catch {
          // already gone
          // 既に消えている
        }
      }
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
      // ベストエフォートの後始末
    }
    try {
      fs.rmSync(extractDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
      // ベストエフォートの後始末
    }
  }
}

// 【補足】ロールバック結果。ok: true なら成功、false なら reason（.old が無い／manifest が無い／rename 失敗）と
// ユーザー向けの詳細 detail を持つ判別可能ユニオン。
export type RollbackResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'no-old' | 'no-manifest' | 'rename-failed';
      detail: string;
    };

/**
 * Rolls back a standalone installation to the previous version (.old directory).
 *
 * 日本語
 * スタンドアロンのインストールを前のバージョン（.old ディレクトリ）に戻す。
 * 【補足】ui/commands/doctorCommand.ts（/doctor のロールバック）から呼ばれる。手順:
 * 1. 更新ロックを持つプロセスが生きていれば中止（更新中にロールバックしない）
 * 2. .old と .old/manifest.json の存在を確認
 * 3. 現行を .failed へ退避 → .old を現行の位置へ → .failed を削除
 * 4. 途中で失敗したら退避した現行を戻し、戻せなければ手動復旧コマンドを案内する
 */
export function rollbackStandaloneUpdate(
  standaloneDir: string,
): RollbackResult {
  const lockPath = path.join(path.dirname(standaloneDir), '.qwen-update.lock');
  try {
    const pidStr = fs.readFileSync(lockPath, 'utf-8').trim();
    const pid = parseInt(pidStr, 10);
    if (!Number.isNaN(pid) && isProcessAlive(pid)) {
      return {
        ok: false,
        reason: 'rename-failed',
        detail:
          'An auto-update is currently in progress. Wait for it to finish before rolling back.',
      };
    }
  } catch {
    // No lock file — safe to proceed
    // ロックファイルが無い — 続行して安全
  }

  const oldDir = `${standaloneDir}.old`;

  if (!fs.existsSync(oldDir)) {
    return { ok: false, reason: 'no-old', detail: `${oldDir} does not exist` };
  }

  const oldManifest = path.join(oldDir, 'manifest.json');
  if (!fs.existsSync(oldManifest)) {
    debugLogger.error('Rollback failed: .old directory has no manifest.json');
    return {
      ok: false,
      reason: 'no-manifest',
      detail: `${oldDir}/manifest.json missing — .old may be corrupt`,
    };
  }

  const failedDir = `${standaloneDir}.failed`;
  try {
    if (fs.existsSync(failedDir)) {
      fs.rmSync(failedDir, { recursive: true, force: true });
    }
    fs.renameSync(standaloneDir, failedDir);
    fs.renameSync(oldDir, standaloneDir);
    debugLogger.info('Rollback successful.');
    try {
      fs.rmSync(failedDir, { recursive: true, force: true });
    } catch {
      debugLogger.debug(`Leftover .failed dir at ${failedDir}, safe to delete`);
    }
    return { ok: true };
  } catch (err) {
    debugLogger.error('Rollback failed:', err);
    // Attempt to restore current if we moved it
    // 現行を移動していたなら元に戻すことを試みる
    if (!fs.existsSync(standaloneDir) && fs.existsSync(failedDir)) {
      try {
        fs.renameSync(failedDir, standaloneDir);
        return {
          ok: false,
          reason: 'rename-failed',
          detail: `Filesystem error: ${(err as Error).message}. Current installation was restored automatically.`,
        };
      } catch {
        // Critical failure — both dirs are in bad state
        // 致命的な失敗 — 両方のディレクトリが不正な状態にある
      }
    }
    return {
      ok: false,
      reason: 'rename-failed',
      detail: `Filesystem error: ${(err as Error).message}. Manual recovery: mv "${oldDir}" "${standaloneDir}"`,
    };
  }
}

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能を Git / GitHub / アーカイブ URL から取得する処理の集まり。
// - cloneFromGit(): git clone（深さ 1）→ 指定 ref を fetch → checkout してコミット SHA を返す。
// - downloadFromGitHubRelease(): GitHub Release のアセット（プラットフォーム別）またはソース tarball を取得・展開。
// - downloadPublicGitHubArchiveFallback(): 古い Git（2.37 未満）で 'public' ネットワークポリシーを守れない場合に、
//   git clone の代わりに codeload.github.com のアーカイブを使う代替経路。
// - downloadFromArchiveUrl() / extractArchiveFile() / extractFile(): https のアーカイブ（.tar.gz / .zip）の
//   ダウンロードと安全な展開。
// - checkForExtensionUpdate(): インストール種別（git / github-release / npm / local 等）ごとの更新確認。
// 主な呼び出し元: extensionManager.ts のインストール・更新処理、managed-package.ts、
// packages/cli/src/commands/extensions/update.ts。
// 共通の方針: ログ・エラーメッセージ中の URL 認証情報は redactUrlCredentials() で伏せる。
// networkPolicy='public' の場合は、名前解決結果を検査して社内ネットワーク等への接続を防ぐ（SSRF 対策）。

import { getErrorMessage } from '../utils/errors.js';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  ExtensionUpdateState,
  type Extension,
  type ExtensionConfig,
  type ExtensionManager,
} from './extensionManager.js';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { checkNpmUpdate } from './npm.js';
import { redactUrlCredentials } from './redaction.js';
import {
  convertCompatibleExtension,
  SUPPORTED_EXTENSION_MANIFESTS,
} from './extension-converter.js';
import {
  AGENT_PLUGIN_MANIFEST,
  getAgentPluginSchemaStatus,
} from './agent-plugins-v1/manifest.js';
import {
  MAX_ARCHIVE_EXPANDED_BYTES,
  assertDirectorySymlinksAreSafe,
  assertTarArchiveLinksAreSafe,
  type TarArchiveSafetyOptions,
} from './archive-safety.js';
import { resolveNetworkTarget } from './network-policy.js';
import { extractZipArchive } from './zip-extraction.js';
import { loadSimpleGit } from '../utils/load-simple-git.js';
import {
  ExtensionCredentialUnavailableError,
  resolveStoredGitCredential,
  type GitCredential,
} from './extension-git-credentials.js';
import { createExtensionGitClient } from './extension-git-client.js';

// 【補足】定数: 対応アーカイブ拡張子、アーカイブのダウンロード絶対タイムアウト（120 秒）と最大サイズ（100 MiB）、
// 'public' ポリシーで git を使う場合に必要な Git の最低バージョン（2.37。http.curloptResolve 等の設定に必要と考えられる【推測】）。
// `as const` は値をリテラル型・読み取り専用として固定する（配列なら readonly タプル型になる）。
const debugLogger = createDebugLogger('EXT_GITHUB');
const SUPPORTED_ARCHIVE_EXTENSIONS = ['.tar.gz', '.zip'] as const;
const ARCHIVE_DOWNLOAD_TIMEOUT_MS = 120_000;
const ARCHIVE_DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024;
const MINIMUM_PINNED_GIT_VERSION = { major: 2, minor: 37 } as const;

// 【補足】以下は GitHub REST API の応答のうち、ここで使う項目だけを表した型（snake_case は API の命名のまま）。
interface GithubReleaseData {
  assets: Asset[];
  tag_name: string;
  tarball_url?: string;
  zipball_url?: string;
}

interface GitHubCommitData {
  sha: string;
}

interface GitHubTreeEntry {
  path?: string;
  type?: string;
}

interface GitHubTreeData {
  tree?: GitHubTreeEntry[];
  truncated?: boolean;
}

interface Asset {
  name: string;
  browser_download_url: string;
}

// 【補足】GitHub からの取得結果。tagName はリリースタグ（ソース tarball にフォールバックした場合も
// リリースのタグ）。type は型上 'git' | 'github-release' だが、downloadFromGitHubRelease() は常に
// 'github-release' を返す（呼び出し側の extensionManager.ts がこの値を installMetadata.type に書き戻す）。
export interface GitHubDownloadResult {
  tagName: string;
  type: 'git' | 'github-release';
}

// 【補足】パス名の末尾が対応アーカイブ拡張子（大文字小文字無視）ならその拡張子を返す。
function getSupportedArchiveExtensionFromPathname(
  pathname: string,
): string | undefined {
  const normalizedPathname = pathname.toLowerCase();
  return SUPPORTED_ARCHIVE_EXTENSIONS.find((extension) =>
    normalizedPathname.endsWith(extension),
  );
}

// 【補足】URL を解析してパス名部分の拡張子を判定する（クエリ文字列は除外される）。解析できなければ undefined。
function getSupportedArchiveExtension(url: string): string | undefined {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return undefined;
  }
  return getSupportedArchiveExtensionFromPathname(pathname);
}

// 【補足】ローカルファイルパスが対応アーカイブか（呼び出し元: extensionManager.ts のローカルアーカイブ判定）。
export function isSupportedArchivePath(source: string): boolean {
  return getSupportedArchiveExtensionFromPathname(source) !== undefined;
}

/**
 * Archive-shaped URL regardless of scheme.
 *
 * Single source of truth for "does this URL's pathname end in a supported
 * archive extension" — callers that need the scheme policy (HTTPS-only
 * downloads, insecure-scheme rejections) layer it on top of this instead of
 * re-deriving the pathname themselves, so a future change to how a URL's
 * pathname is derived (matrix parameters, percent-decoding, …) keeps every
 * consumer in sync automatically.
 *
 * 日本語
 * スキームに関係なく、アーカイブの形をした URL かどうか。
 *
 * 「この URL のパス名が対応アーカイブ拡張子で終わるか」を判定する唯一の情報源。
 * スキームのポリシー（HTTPS のみのダウンロード、安全でないスキームの拒否）が必要な呼び出し側は、
 * パス名を自前で導き直すのではなく、この関数の上にそのポリシーを重ねる。そうすれば将来 URL のパス名の
 * 導き方（マトリクスパラメータ、パーセントデコード等）を変えても、すべての利用箇所が自動的に揃う。
 * 【補足】利用箇所: marketplace.ts の parseInstallSource()（http:// のアーカイブを専用エラーで拒否）。
 */
export function isArchiveShapedUrl(source: string): boolean {
  return getSupportedArchiveExtension(source) !== undefined;
}

// 【補足】https:// かつアーカイブ拡張子の URL か。marketplace.ts で type='archive-url' の判定に使われる。
export function isSupportedArchiveUrl(source: string): boolean {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(source);
  } catch {
    return false;
  }

  return (
    parsedUrl.protocol === 'https:' &&
    getSupportedArchiveExtension(source) !== undefined
  );
}

// 【補足】元のエラーと同じクラス（プロトタイプ）・同じプロパティ（stack 等）を持つ複製を作り、
// message だけを伏せ字済みの文字列に差し替える。Error の cause に元エラーをそのまま入れると
// URL 中の認証情報がログに漏れるため、型情報は保ったまま安全な cause にする。
function createRedactedErrorCause(error: unknown, message: string): Error {
  if (!(error instanceof Error)) {
    return new Error(message);
  }
  const cause = Object.create(Object.getPrototypeOf(error)) as Error;
  Object.defineProperties(cause, Object.getOwnPropertyDescriptors(error));
  Object.defineProperty(cause, 'message', {
    value: message,
    configurable: true,
    writable: true,
  });
  return cause;
}

// 【補足】環境変数 GITHUB_TOKEN（プライベートリポジトリやレート制限緩和に使う）。
function getGitHubToken(): string | undefined {
  return process.env['GITHUB_TOKEN'];
}

// 【補足】GITHUB_TOKEN があり、ソースが https://github.com で URL 自体にユーザー名が無い場合だけ、
// git の HTTPS 認証情報（ユーザー名にトークン）として使う。他ホストにトークンを送らないための限定。
function getGitHubCredential(source: string): GitCredential | undefined {
  const token = getGitHubToken();
  if (!token) return undefined;
  try {
    const parsedUrl = new URL(source);
    if (
      parsedUrl.protocol === 'https:' &&
      parsedUrl.hostname === 'github.com' &&
      !parsedUrl.username
    ) {
      return { username: token, password: '' };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

type LocalGitVersion = {
  major: number;
  minor: number;
  patch?: number | string;
};

// The local Git version cannot change within a process lifetime, so probe it
// once instead of spawning a `git version` subprocess from both the fallback
// gate and the pinned-Git assert for every extension.
//
// 日本語
// ローカルの Git のバージョンはプロセスの生存中に変わらないので、一度だけ調べる。
// フォールバック判定と pinned-Git（接続先固定の Git）の確認の両方で、拡張機能ごとに
// `git version` サブプロセスを起動するのを避けるため。
// 【補足】Promise 自体をキャッシュするので、同時に複数回呼ばれても子プロセスは 1 回だけ起動される。
// `??=` は「左辺が null/undefined のときだけ代入」する演算子。
let localGitVersionPromise: Promise<LocalGitVersion> | undefined;

function getLocalGitVersion(): Promise<LocalGitVersion> {
  localGitVersionPromise ??= (async () => {
    const { simpleGit } = await loadSimpleGit();
    return await simpleGit().version();
  })();
  return localGitVersionPromise;
}

// 【補足】テスト用: キャッシュしたバージョンを消す。
export function resetLocalGitVersionCacheForTesting(): void {
  localGitVersionPromise = undefined;
}

// 【補足】Git のバージョンが MINIMUM_PINNED_GIT_VERSION（2.37）以上か。
function isPinnedGitVersionSupported(version: {
  major: number;
  minor: number;
}): boolean {
  return (
    version.major > MINIMUM_PINNED_GIT_VERSION.major ||
    (version.major === MINIMUM_PINNED_GIT_VERSION.major &&
      version.minor >= MINIMUM_PINNED_GIT_VERSION.minor)
  );
}

async function isPinnedGitSupported(): Promise<boolean> {
  return isPinnedGitVersionSupported(await getLocalGitVersion());
}

// 【補足】'public' ポリシーでの git 利用前に呼び、Git が古ければ対処法を含むエラーにする。
async function assertPinnedGitSupported(): Promise<void> {
  const version = await getLocalGitVersion();
  if (!isPinnedGitVersionSupported(version)) {
    const detectedVersion = [version.major, version.minor, version.patch]
      .filter((component) => component !== undefined)
      .join('.');
    throw new Error(
      `Public extension Git installs require Git 2.37 or newer unless the source is an anonymous public GitHub root repository; found Git ${detectedVersion}. Upgrade Git for credentialed, non-GitHub, nested, submodule, or Git LFS installs.`,
    );
  }
}

// 【補足】'public' ポリシーで git に渡す `-c` 設定群。
// - http.curloptResolve: 検査済みの IP アドレスに名前解決を固定（DNS リバインディング対策）
// - http.followRedirects=false: リダイレクトで別ホストへ誘導されるのを防ぐ
// - http.proxy=: プロキシ設定を無効化
// - protocol.allow=never + protocol.https.allow=always: https 以外のプロトコル（file:, ssh: 等）を禁止
function createPinnedGitConfig(curlResolve: string): string[] {
  return [
    `http.curloptResolve=${curlResolve}`,
    'http.followRedirects=false',
    'http.proxy=',
    'protocol.allow=never',
    'protocol.https.allow=always',
  ];
}

// 【補足】取得する ref（ブランチ・タグ・コミット）を決める。未指定なら HEAD。
// `-` で始まる ref は git コマンドのオプションとして解釈される恐れがある（引数インジェクション）ので拒否する。
function resolveGitRef(ref: string | undefined): string {
  const resolvedRef = ref || 'HEAD';
  if (resolvedRef.startsWith('-')) {
    throw new Error('Git refs must not start with "-".');
  }
  return resolvedRef;
}

/**
 * Clones a Git repository to a specified local path.
 *
 * 日本語
 * Git リポジトリを指定したローカルパスにクローンする。
 * 【補足】処理の流れ:
 * 1. 'public' ポリシーなら HTTPS 必須・Git 2.37 以上を確認し、検査済みの接続先に固定する設定を作る。
 * 2. 認証情報（引数、無ければ GITHUB_TOKEN）付きで git クライアントを作る（extension-git-client.ts）。
 * 3. 深さ 1 で clone → 指定 ref を fetch → FETCH_HEAD を checkout。
 * 4. チェックアウトしたコミット SHA を返す（呼び出し側で gitCommit として保存される）。
 * 失敗時は中断（abort）ならそのまま中断として再送出し、それ以外は認証情報を伏せたエラーに包み直す。
 * hideSource=true（一時的な認証情報で取得する場合）は、エラーメッセージにソース URL 自体を出さない。
 * @param installMetadata The metadata for the extension to install.（インストールする拡張機能のメタデータ）
 * @param destination The destination path to clone the repository to.（クローン先のパス）
 */
export async function cloneFromGit(
  installMetadata: ExtensionInstallMetadata,
  destination: string,
  signal?: AbortSignal,
  credential?: GitCredential,
  hideSource = false,
): Promise<string> {
  const redactedSource = hideSource
    ? 'credentialed HTTPS Git source'
    : redactUrlCredentials(installMetadata.source);
  try {
    const refToFetch = resolveGitRef(installMetadata.ref);
    const { simpleGit } = await loadSimpleGit();
    let networkConfig: string[] = [];
    if (installMetadata.networkPolicy === 'public') {
      if (!/^https:/i.test(installMetadata.source)) {
        throw new Error('Public extension Git installs must use HTTPS.');
      }
      await assertPinnedGitSupported();
      const networkTarget = await resolveNetworkTarget(
        installMetadata.source,
        installMetadata.networkPolicy,
        signal,
      );
      networkConfig = networkTarget.curlResolve
        ? createPinnedGitConfig(networkTarget.curlResolve)
        : [];
    }
    const effectiveCredential =
      credential ?? getGitHubCredential(installMetadata.source);
    const git = createExtensionGitClient(simpleGit, {
      baseDir: destination,
      signal,
      networkPolicy: installMetadata.networkPolicy,
      networkConfig,
      authentication: effectiveCredential
        ? { source: installMetadata.source, credential: effectiveCredential }
        : undefined,
    });
    signal?.throwIfAborted();
    // On Windows, symlinks require elevated privileges by default, so we
    // disable them to avoid "Permission denied" errors during checkout.
    //
    // 日本語
    // Windows ではシンボリックリンクの作成に既定で管理者権限が必要なため、
    // チェックアウト時の "Permission denied" エラーを避けるために無効化する。
    const symlinkValue = os.platform() === 'win32' ? 'false' : 'true';
    await git.clone(installMetadata.source, './', [
      '-c',
      `core.symlinks=${symlinkValue}`,
      '--depth',
      '1',
    ]);
    signal?.throwIfAborted();

    const remotes = await git.getRemotes(true);
    if (remotes.length === 0) {
      throw new Error(`Unable to find any remotes for repo ${redactedSource}`);
    }

    const remoteUrl = remotes[0].refs.fetch;
    if (!remoteUrl) {
      throw new Error(`Unable to find a fetch URL for repo ${redactedSource}`);
    }
    await git.fetch(remoteUrl, refToFetch);
    signal?.throwIfAborted();

    // Detached HEAD is expected here — we only need the fetched content.
    // ここでは detached HEAD（ブランチに属さない HEAD）になるのが想定どおり — 取得した内容だけが必要なため。
    await git.checkout('FETCH_HEAD');
    signal?.throwIfAborted();
    return (await git.revparse(['HEAD'])).trim();
  } catch (error) {
    if (
      signal?.aborted &&
      (error === signal.reason ||
        (error instanceof Error && error.name === 'AbortError'))
    ) {
      signal.throwIfAborted();
    }
    const redactedErrorMessage = redactUrlCredentials(getErrorMessage(error));
    throw new Error(
      `Failed to clone Git repository from ${redactedSource} ${redactedErrorMessage}`,
      {
        cause: createRedactedErrorCause(error, redactedErrorMessage),
      },
    );
  }
}

// 【補足】GitHub のリポジトリ指定（`owner/repo` または https://github.com/owner/repo(.git)）から
// owner と repo を取り出す。github.com 以外や形式違いは例外。
// 呼び出し元: marketplace.ts（マーケットプレイス設定の取得）、extensionManager.ts、このファイルの Release 取得処理。
export function parseGitHubRepoForReleases(source: string): {
  owner: string;
  repo: string;
} {
  // Default to a github repo path, so `source` can be just an org/repo
  // github のリポジトリパスを既定のベースにするので、`source` は org/repo だけでもよい
  const parsedUrl = URL.parse(source, 'https://github.com');
  // The pathname should be "/owner/repo".
  // パス名は "/owner/repo" であるはず。
  const parts = parsedUrl?.pathname.substring(1).split('/');
  if (parts?.length !== 2 || parsedUrl?.host !== 'github.com') {
    throw new Error(
      `Invalid GitHub repository source: ${redactUrlCredentials(source)}. Expected "owner/repo" or a github repo uri.`,
    );
  }
  const owner = parts[0];
  // Strip a trailing `.git` suffix (from clone-style URLs like `owner/repo.git`)
  // only. An unanchored replace would mangle repo names that merely contain
  // `.git`, e.g. GitHub Pages repos named `<user>.github.io`.
  //
  // 日本語
  // 末尾の `.git`（`owner/repo.git` のような clone 形式の URL 由来）だけを取り除く。
  // 位置を固定しない置換だと、`.git` を含むだけのリポジトリ名（例: GitHub Pages の
  // `<user>.github.io`）を壊してしまう。
  const repo = parts[1].replace(/\.git$/, '');

  if (owner.startsWith('git@github.com')) {
    throw new Error(
      `GitHub release-based extensions are not supported for SSH. You must use an HTTPS URI with a personal access token to download releases from private repositories. You can set your personal access token in the GITHUB_TOKEN environment variable and install the extension via SSH.`,
    );
  }

  return { owner, repo };
}

// 【補足】古い Git 向けアーカイブフォールバックの対象になれるか、URL を厳しく検査する。
// 認証情報・ポート・クエリ・フラグメントを含まない https://github.com/{owner}/{repo}[.git] だけを許す。
function parseAnonymousPublicGitHubRepo(source: string): {
  owner: string;
  repo: string;
} {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new Error('Older-Git fallback requires a valid GitHub HTTPS URL.');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Older-Git fallback only supports anonymous https://github.com/{owner}/{repo}[.git] sources.',
    );
  }
  const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.pathname);
  if (!match || !match[1] || !match[2]) {
    throw new Error(
      'Older-Git fallback only supports a GitHub repository root URL.',
    );
  }
  return { owner: match[1], repo: match[2] };
}

// 【補足】git clone の代わりにアーカイブフォールバックを使うべきかを判定する。条件:
// type が git、'public' ポリシー、保存認証情報・マーケットプレイス・プラグイン選択・外部コンテンツ無し、
// 匿名の公開 GitHub ルートリポジトリ URL、かつローカル Git が 2.37 未満。
// 呼び出し元: extensionManager.ts（Release 取得に失敗した後の分岐）、このファイルの checkForExtensionUpdate()。
export async function shouldUsePublicGitHubArchiveFallback(
  installMetadata: ExtensionInstallMetadata,
): Promise<boolean> {
  if (
    installMetadata.type !== 'git' ||
    installMetadata.networkPolicy !== 'public' ||
    installMetadata.credentialPersistence ||
    installMetadata.marketplaceConfig ||
    installMetadata.pluginName ||
    installMetadata.externalContent
  ) {
    return false;
  }
  try {
    parseAnonymousPublicGitHubRepo(installMetadata.source);
  } catch {
    return false;
  }
  return !(await isPinnedGitSupported());
}

// A Git LFS pointer is a small text file (~130 bytes). Only files small
// enough to plausibly be pointers are read, keeping the scan cheap.
//
// 日本語
// Git LFS のポインタは小さなテキストファイル（約 130 バイト）。ポインタでありうる程度に小さいファイルだけを
// 読むことで、走査のコストを抑える。
const GIT_LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';
const MAX_LFS_POINTER_SCAN_BYTES = 512;

// 【補足】展開したアーカイブが git clone と同じ結果になるか（git の意味論を保っているか）を検査する。
// サブモジュール（ルートの .gitmodules）や Git LFS のポインタファイルがあると、アーカイブには本当の中身が
// 含まれないため拒否する。スタック（pending 配列）を使った非再帰の深さ優先走査。
async function assertArchivePreservesGitSemantics(destination: string) {
  const pending = [destination];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const isArchiveRoot = directory === destination;
    for (const entry of await fs.promises.readdir(directory, {
      withFileTypes: true,
    })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      // Git gives submodule semantics only to a root-level `.gitmodules`;
      // a nested copy is an inert regular file.
      // Git がサブモジュールとして扱うのはルート直下の `.gitmodules` だけで、
      // 入れ子の場所にあるコピーは何の効果もない普通のファイルである。
      if (isArchiveRoot && entry.name === '.gitmodules') {
        throw new Error(
          'Older-Git fallback does not support repositories with submodules.',
        );
      }
      // Detect Git LFS by pointer-file content rather than `.gitattributes`
      // grammar: codeload archives honor `.gitattributes` `export-ignore`,
      // so the attributes file itself can be hidden from the extracted tree,
      // and attribute macros or case-variant names also bypass a
      // grammar-only check. Any LFS-tracked file arrives as a raw pointer
      // file, so scanning for pointer content catches every variant.
      //
      // 日本語
      // Git LFS の検出は `.gitattributes` の文法ではなく、ポインタファイルの内容で行う。
      // codeload のアーカイブは `.gitattributes` の `export-ignore` に従うので、属性ファイル自体が
      // 展開後のツリーから隠されうるし、属性マクロや大文字小文字違いの名前も文法だけのチェックをすり抜ける。
      // LFS 管理のファイルはすべて生のポインタファイルとして届くので、ポインタの内容を走査すれば
      // どの変種も検出できる。
      const stats = await fs.promises.stat(entryPath);
      if (stats.size > MAX_LFS_POINTER_SCAN_BYTES) {
        continue;
      }
      const content = await fs.promises.readFile(entryPath, 'utf8');
      if (content.startsWith(GIT_LFS_POINTER_PREFIX)) {
        throw new Error(
          'Older-Git fallback does not support repositories using Git LFS.',
        );
      }
    }
  }
}

// codeload archives honor `.gitattributes` `export-ignore`, so a repository
// can strip its root `.gitmodules` from the archive and slip past the
// extracted-tree presence check above. The commit's tree object still lists
// every path regardless of export-ignore, so verify it directly: a root
// `.gitmodules` blob or any gitlink (type `commit`) entry means the archive
// would silently drop submodule content.
//
// 日本語
// codeload のアーカイブは `.gitattributes` の `export-ignore` に従うので、リポジトリはルートの
// `.gitmodules` をアーカイブから取り除き、上記の展開後ツリーでの存在チェックをすり抜けられる。
// コミットのツリーオブジェクトは export-ignore に関係なくすべてのパスを列挙するので、それを直接検証する:
// ルートの `.gitmodules` blob や gitlink（type が `commit`）のエントリがあれば、アーカイブでは
// サブモジュールの内容が黙って欠落することを意味する。
// 【補足】GitHub API の git/trees を recursive=1 で取得する。一覧が切り詰められた（truncated）場合は
// 検証できないので安全側に倒して拒否する。
async function assertGitHubTreeHasNoSubmodules(
  owner: string,
  repo: string,
  commitSha: string,
  signal?: AbortSignal,
): Promise<void> {
  const treeData = await fetchJson<GitHubTreeData>(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`,
    signal,
    'public',
    false,
  );
  if (treeData.truncated) {
    throw new Error(
      'Older-Git fallback cannot verify that the repository is free of submodules because GitHub truncated the tree listing.',
    );
  }
  const entries = Array.isArray(treeData.tree) ? treeData.tree : [];
  const hasSubmoduleSemantics = entries.some(
    (entry) => entry?.path === '.gitmodules' || entry?.type === 'commit',
  );
  if (hasSubmoduleSemantics) {
    throw new Error(
      'Older-Git fallback does not support repositories with submodules.',
    );
  }
}

// 【補足】ref（ブランチ名・タグ・HEAD 等）を GitHub API でコミット SHA（40 桁 16 進）に解決する。
// SHA に固定してからアーカイブを取得するので、検査したツリーと取得した内容が一致する。
async function resolvePublicGitHubCommitSha(
  owner: string,
  repo: string,
  ref: string,
  signal?: AbortSignal,
): Promise<string> {
  const commitData = await fetchJson<GitHubCommitData>(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
    signal,
    'public',
    false,
  );
  if (!/^[a-f0-9]{40}$/i.test(commitData.sha)) {
    throw new Error('GitHub returned an invalid commit SHA.');
  }
  return commitData.sha.toLowerCase();
}

// 【補足】古い Git 向けのフォールバック本体。手順:
// 1. URL を検査し、ref をコミット SHA に解決。2. ツリーにサブモジュールが無いことを確認。
// 3. codeload.github.com から SHA 指定の tar.gz を取得（GITHUB_TOKEN は送らない＝匿名）。
// 4. 資源上限付きで展開（リポジトリ内に閉じたシンボリックリンクは許可）。
// 5. 一時アーカイブを削除し、LFS 等が無いことを確認して SHA を返す。
export async function downloadPublicGitHubArchiveFallback(
  installMetadata: ExtensionInstallMetadata,
  destination: string,
  signal?: AbortSignal,
): Promise<string> {
  const { owner, repo } = parseAnonymousPublicGitHubRepo(
    installMetadata.source,
  );
  const commitSha = await resolvePublicGitHubCommitSha(
    owner,
    repo,
    installMetadata.ref || 'HEAD',
    signal,
  );
  await assertGitHubTreeHasNoSubmodules(owner, repo, commitSha, signal);
  // A random staging name avoids clobbering (or being filtered out as) a
  // repository file that happens to share the archive name.
  // ランダムな一時ファイル名にすることで、たまたまアーカイブと同じ名前を持つリポジトリ内のファイルを
  // 上書きしたり、そのファイルとして除外されたりするのを避ける。
  const archivePath = path.join(
    destination,
    `github-source-${crypto.randomUUID()}.tar.gz`,
  );
  await downloadFile(
    `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${commitSha}`,
    archivePath,
    { includeGitHubToken: false, networkPolicy: 'public' },
    0,
    signal,
  );
  await extractArchiveFile(archivePath, destination, signal, {
    enforceResourceLimits: true,
    // Public repositories legitimately carry in-repo symlinks (the reported
    // case is a root `AGENTS.md -> CLAUDE.md`), and this fallback is the only
    // way to install them without Git 2.37+. Targets that escape the archive
    // root or do not point directly to an archived file are still refused.
    //
    // 日本語
    // 公開リポジトリが正当な理由でリポジトリ内のシンボリックリンクを持つことはある（報告された例は
    // ルートの `AGENTS.md -> CLAUDE.md`）し、Git 2.37 以上が無い環境でそれをインストールする手段は
    // このフォールバックしかない。ただしアーカイブのルート外を指すリンクや、アーカイブ内のファイルを
    // 直接指さないリンクは引き続き拒否する。
    allowContainedSymlinks: true,
  });
  await fs.promises.unlink(archivePath);
  await assertArchivePreservesGitSemantics(destination);
  return commitSha;
}

// 【補足】GitHub API でリリース情報を取得する。ref があればそのタグのリリース、無ければ最新リリース。
async function fetchReleaseFromGithub(
  owner: string,
  repo: string,
  ref?: string,
  signal?: AbortSignal,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
): Promise<GithubReleaseData> {
  const endpoint = ref ? `releases/tags/${ref}` : 'releases/latest';
  const url = `https://api.github.com/repos/${owner}/${repo}/${endpoint}`;
  return await fetchJson(url, signal, networkPolicy);
}

// 【補足】インストール済み拡張機能に更新があるかを判定する。インストール種別ごとの方法:
// - local: アップロード由来（upload:）は更新不可。元のパス（アーカイブなら一時展開・必要なら形式変換）から
//   設定を読み、version を比較する。
// - npm: npm.ts の checkNpmUpdate() に委譲。
// - archive-url: 再ダウンロード・展開・変換して version を比較する。
// - git: 記録済みコミット（gitCommit、無ければローカルの HEAD）と、`git ls-remote` で得たリモートの
//   コミットを比較する（古い Git + public ポリシーなら GitHub API で SHA を解決）。
// - github-release: 最新（または ref 指定）リリースのタグ名と、保存済み releaseTag を比較する。
// 外部コンテンツを含むもの（Claude マーケットプレイスの外部ソースプラグイン等）は更新不可。
// 失敗は基本的に ERROR / NOT_UPDATABLE 状態として返すが、中断と「保存済み認証情報が使えない」エラーは再送出する。
// 呼び出し元: extensionManager.ts、packages/cli/src/commands/extensions/update.ts、
// packages/cli/src/ui/components/extensions/views/ExtensionActionsView.tsx。
export async function checkForExtensionUpdate(
  extension: Extension,
  extensionManager: ExtensionManager,
  signal?: AbortSignal,
): Promise<ExtensionUpdateState> {
  signal?.throwIfAborted();
  const installMetadata = extension.installMetadata;
  if (installMetadata?.type === 'local') {
    if (installMetadata.source.startsWith('upload:')) {
      return ExtensionUpdateState.NOT_UPDATABLE;
    }
    let latestConfig: ExtensionConfig | undefined;
    let tempDir: string | undefined;
    let convertedDir: string | undefined;
    try {
      let extensionDir = installMetadata.source;
      if (isSupportedArchivePath(installMetadata.source)) {
        tempDir = await fs.promises.mkdtemp(
          path.join(os.tmpdir(), 'extension-archive-update-'),
        );
        signal?.throwIfAborted();
        await extractArchiveFile(installMetadata.source, tempDir, signal);
        signal?.throwIfAborted();
        extensionDir = tempDir;
      }
      // 【補足】アーカイブ展開した場合や Qoder プラグインの場合は、Qwen 形式へ変換してから設定を読む
      // （変換先の一時ディレクトリは finally で削除する）。
      if (tempDir !== undefined || installMetadata.originSource === 'Qoder') {
        const sourceBeforeConversion = extensionDir;
        const converted = await convertCompatibleExtension(
          sourceBeforeConversion,
          installMetadata.pluginName,
          installMetadata.networkPolicy,
          signal,
        );
        extensionDir = converted.extensionDir;
        if (extensionDir !== sourceBeforeConversion) {
          convertedDir = extensionDir;
        }
      }
      signal?.throwIfAborted();
      latestConfig = extensionManager.loadExtensionConfig({
        extensionDir,
      });
    } catch (e) {
      signal?.throwIfAborted();
      debugLogger.error(
        `Failed to check for update for local extension "${extension.name}". Could not load extension from source path: ${redactUrlCredentials(installMetadata.source)}. Error: ${redactUrlCredentials(getErrorMessage(e))}`,
      );
      return ExtensionUpdateState.NOT_UPDATABLE;
    } finally {
      if (tempDir) {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      }
      if (convertedDir) {
        await fs.promises.rm(convertedDir, { recursive: true, force: true });
      }
    }

    if (!latestConfig) {
      debugLogger.error(
        `Failed to check for update for local extension "${extension.name}". Could not load extension from source path: ${redactUrlCredentials(installMetadata.source)}`,
      );
      return ExtensionUpdateState.NOT_UPDATABLE;
    }
    if (latestConfig.version !== extension.version) {
      return ExtensionUpdateState.UPDATE_AVAILABLE;
    }
    return ExtensionUpdateState.UP_TO_DATE;
  }
  if (installMetadata?.type === 'npm') {
    return checkNpmUpdate(installMetadata, signal);
  }
  if (installMetadata?.type === 'archive-url') {
    let tempDir: string | undefined;
    let convertedDir: string | undefined;
    try {
      tempDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'extension-archive-update-'),
      );
      await downloadFromArchiveUrl(installMetadata, tempDir, signal);
      const converted = await convertCompatibleExtension(
        tempDir,
        installMetadata.pluginName,
        installMetadata.networkPolicy,
        signal,
      );
      const extensionDir = converted.extensionDir;
      if (extensionDir !== tempDir) {
        convertedDir = extensionDir;
      }
      const latestConfig = extensionManager.loadExtensionConfig({
        extensionDir,
      });
      if (!latestConfig) {
        debugLogger.error(
          `Failed to check for update for archive URL extension "${extension.name}". Could not load extension from source URL: ${redactUrlCredentials(installMetadata.source)}`,
        );
        return ExtensionUpdateState.ERROR;
      }
      if (latestConfig.version !== extension.version) {
        return ExtensionUpdateState.UPDATE_AVAILABLE;
      }
      return ExtensionUpdateState.UP_TO_DATE;
    } catch (error) {
      signal?.throwIfAborted();
      debugLogger.error(
        `Failed to check for update for archive URL extension "${extension.name}" from ${redactUrlCredentials(installMetadata.source)}: ${redactUrlCredentials(getErrorMessage(error))}`,
      );
      return ExtensionUpdateState.ERROR;
    } finally {
      if (tempDir) {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      }
      if (convertedDir) {
        await fs.promises.rm(convertedDir, { recursive: true, force: true });
      }
    }
  }
  if (
    !installMetadata ||
    (installMetadata.type !== 'git' &&
      installMetadata.type !== 'github-release')
  ) {
    return ExtensionUpdateState.NOT_UPDATABLE;
  }
  // 【補足】外部コンテンツ（マーケットプレイスが別リポジトリ等を参照するプラグイン）は、
  // このリポジトリの更新有無だけでは判定できないので更新確認の対象外にする。
  // externalContent が未記録の古いインストールでは、Claude 由来かつ pluginName 付きなら同様に扱う。
  if (
    installMetadata.externalContent === true ||
    (installMetadata.externalContent === undefined &&
      installMetadata.originSource === 'Claude' &&
      installMetadata.pluginName !== undefined)
  ) {
    return ExtensionUpdateState.NOT_UPDATABLE;
  }
  try {
    if (installMetadata.type === 'git') {
      const refToCheck = resolveGitRef(installMetadata.ref);
      const storedCredential =
        installMetadata.credentialPersistence === 'stored'
          ? (await resolveStoredGitCredential(extension.path)).credential
          : undefined;
      if (await shouldUsePublicGitHubArchiveFallback(installMetadata)) {
        if (!installMetadata.gitCommit) {
          return ExtensionUpdateState.NOT_UPDATABLE;
        }
        const { owner, repo } = parseAnonymousPublicGitHubRepo(
          installMetadata.source,
        );
        const remoteSha = await resolvePublicGitHubCommitSha(
          owner,
          repo,
          refToCheck,
          signal,
        );
        return remoteSha === installMetadata.gitCommit
          ? ExtensionUpdateState.UP_TO_DATE
          : ExtensionUpdateState.UPDATE_AVAILABLE;
      }
      const { simpleGit } = await loadSimpleGit();
      if (installMetadata.networkPolicy === 'public') {
        await assertPinnedGitSupported();
      }
      let remoteUrl: string;
      let localHash: string;
      if (installMetadata.gitCommit) {
        remoteUrl = installMetadata.source;
        localHash = installMetadata.gitCommit;
      } else {
        if (
          installMetadata.originSource === 'Claude' ||
          installMetadata.originSource === 'Qoder'
        ) {
          return ExtensionUpdateState.NOT_UPDATABLE;
        }
        const localGit = simpleGit(
          extension.path,
          signal ? { abort: signal } : undefined,
        );
        const remotes = await localGit.getRemotes(true);
        signal?.throwIfAborted();
        if (remotes.length === 0) {
          debugLogger.error('No git remotes found.');
          return ExtensionUpdateState.ERROR;
        }
        const fetchedRemoteUrl = remotes[0].refs.fetch;
        if (!fetchedRemoteUrl) {
          debugLogger.error(
            `No fetch URL found for git remote ${remotes[0].name}.`,
          );
          return ExtensionUpdateState.ERROR;
        }
        remoteUrl = fetchedRemoteUrl;
        localHash = await localGit.revparse(['HEAD']);
      }
      let networkConfig: string[] = [];
      if (installMetadata.networkPolicy === 'public') {
        const parsedRemote = new URL(remoteUrl);
        parsedRemote.username = '';
        parsedRemote.password = '';
        const remoteTarget = await resolveNetworkTarget(
          parsedRemote,
          installMetadata.networkPolicy,
          signal,
        );
        networkConfig = remoteTarget.curlResolve
          ? createPinnedGitConfig(remoteTarget.curlResolve)
          : [];
      }
      signal?.throwIfAborted();
      const effectiveCredential =
        storedCredential ?? getGitHubCredential(remoteUrl);
      const git = createExtensionGitClient(simpleGit, {
        baseDir: extension.path,
        signal,
        networkPolicy: installMetadata.networkPolicy,
        networkConfig,
        authentication: effectiveCredential
          ? { source: remoteUrl, credential: effectiveCredential }
          : undefined,
      });
      // 【補足】注釈付きタグ（annotated tag）は ls-remote でタグオブジェクト自体の SHA と、
      // `^{}` 付き（peeled）のコミット SHA の 2 行を返す。比較すべきはコミット SHA なので peeled 行を優先する。
      const refPatterns = installMetadata.ref
        ? [refToCheck, `${refToCheck}^{}`]
        : [refToCheck];

      const lsRemoteOutput = await git.listRemote([remoteUrl, ...refPatterns]);
      signal?.throwIfAborted();

      if (typeof lsRemoteOutput !== 'string' || lsRemoteOutput.trim() === '') {
        debugLogger.error(`Git ref ${refToCheck} not found.`);
        return ExtensionUpdateState.ERROR;
      }

      const remoteLines = lsRemoteOutput.trim().split('\n');
      const peeledLine = remoteLines.find((line) =>
        line.split('\t')[1]?.endsWith('^{}'),
      );
      const remoteLine = peeledLine ?? remoteLines[0];
      const remoteHash = remoteLine?.split('\t')[0];
      signal?.throwIfAborted();

      if (!remoteHash) {
        debugLogger.error(
          `Unable to parse hash from git ls-remote output "${lsRemoteOutput}"`,
        );
        return ExtensionUpdateState.ERROR;
      }
      if (remoteHash === localHash) {
        return ExtensionUpdateState.UP_TO_DATE;
      }
      return ExtensionUpdateState.UPDATE_AVAILABLE;
    } else {
      const { source, releaseTag } = installMetadata;
      if (!source) {
        debugLogger.error('No "source" provided for extension.');
        return ExtensionUpdateState.ERROR;
      }
      const { owner, repo } = parseGitHubRepoForReleases(source);

      const releaseData = await fetchReleaseFromGithub(
        owner,
        repo,
        installMetadata.ref,
        signal,
        installMetadata.networkPolicy,
      );
      if (releaseData.tag_name !== releaseTag) {
        return ExtensionUpdateState.UPDATE_AVAILABLE;
      }
      return ExtensionUpdateState.UP_TO_DATE;
    }
  } catch (error) {
    if (error instanceof ExtensionCredentialUnavailableError) throw error;
    signal?.throwIfAborted();
    debugLogger.error(
      `Failed to check for updates for extension "${redactUrlCredentials(installMetadata.source)}": ${redactUrlCredentials(getErrorMessage(error))}`,
    );
    return ExtensionUpdateState.ERROR;
  }
}

// 【補足】GitHub Release から拡張機能を取得・展開する。手順:
// 1. リリース情報を取得し、findReleaseAsset() で実行環境（target、未指定なら現在の OS/arch）向けのアセットを選ぶ。
// 2. 該当アセットが無ければ、リリースのソース tarball（無ければ zipball）を使う（拡張子を補う）。
// 3. GITHUB_TOKEN 付きでダウンロード（別ホストへのリダイレクト時はトークンを外す）し、展開後にアーカイブを削除。
// 呼び出し元: extensionManager.ts（git / github-release インストール時はまずこれを試す）、managed-package.ts。
export async function downloadFromGitHubRelease(
  installMetadata: ExtensionInstallMetadata,
  destination: string,
  signal?: AbortSignal,
  target?: { platform: string; arch: string },
  archiveSafety: TarArchiveSafetyOptions = {},
): Promise<GitHubDownloadResult> {
  const { source, ref } = installMetadata;
  const { owner, repo } = parseGitHubRepoForReleases(source);

  const releaseData = await fetchReleaseFromGithub(
    owner,
    repo,
    ref,
    signal,
    installMetadata.networkPolicy,
  );
  if (!releaseData) {
    throw new Error(`No release data found for ${owner}/${repo} at tag ${ref}`);
  }

  const asset = findReleaseAsset(releaseData.assets, target);
  let archiveUrl: string | undefined;
  let isTar = false;
  let isZip = false;
  if (asset) {
    archiveUrl = asset.browser_download_url;
  } else {
    if (releaseData.tarball_url) {
      archiveUrl = releaseData.tarball_url;
      isTar = true;
    } else if (releaseData.zipball_url) {
      archiveUrl = releaseData.zipball_url;
      isZip = true;
    }
  }
  if (!archiveUrl) {
    throw new Error(
      `No assets found for release with tag ${releaseData.tag_name}`,
    );
  }
  let downloadedAssetPath = path.join(
    destination,
    path.basename(new URL(archiveUrl).pathname),
  );
  if (isTar && !downloadedAssetPath.endsWith('.tar.gz')) {
    downloadedAssetPath += '.tar.gz';
  } else if (isZip && !downloadedAssetPath.endsWith('.zip')) {
    downloadedAssetPath += '.zip';
  }

  try {
    await downloadFile(
      archiveUrl,
      downloadedAssetPath,
      {
        includeGitHubToken: true,
        networkPolicy: installMetadata.networkPolicy,
      },
      0,
      signal,
    );
  } catch (error) {
    throw new Error(
      `Failed to download release from ${redactUrlCredentials(installMetadata.source)}: ${redactUrlCredentials(getErrorMessage(error))}`,
    );
  }

  signal?.throwIfAborted();
  await extractArchiveFile(
    downloadedAssetPath,
    destination,
    signal,
    archiveSafety,
  );
  signal?.throwIfAborted();

  await fs.promises.unlink(downloadedAssetPath);
  return {
    tagName: releaseData.tag_name,
    type: 'github-release',
  };
}

// 【補足】https のアーカイブ URL（type='archive-url'）をダウンロードして destination に展開する。
// GITHUB_TOKEN は送らない（任意のホストに GitHub の認証情報を漏らさないため）。
export async function downloadFromArchiveUrl(
  installMetadata: ExtensionInstallMetadata,
  destination: string,
  signal?: AbortSignal,
  archiveSafety: TarArchiveSafetyOptions = {},
): Promise<void> {
  const archiveExtension = getSupportedArchiveExtension(installMetadata.source);
  if (!archiveExtension) {
    throw new Error(
      `Unsupported archive URL for extension install: ${redactUrlCredentials(installMetadata.source)}`,
    );
  }

  const archiveName =
    path.basename(new URL(installMetadata.source).pathname) ||
    `extension${archiveExtension}`;
  const downloadedAssetPath = path.join(destination, archiveName);

  try {
    await downloadFile(
      installMetadata.source,
      downloadedAssetPath,
      {
        includeGitHubToken: false,
        networkPolicy: installMetadata.networkPolicy,
      },
      0,
      signal,
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(
      `Failed to download archive from ${redactUrlCredentials(installMetadata.source)}: ${redactUrlCredentials(getErrorMessage(error))}`,
    );
  }

  signal?.throwIfAborted();
  await extractArchiveFile(
    downloadedAssetPath,
    destination,
    signal,
    archiveSafety,
  );
  signal?.throwIfAborted();
  await fs.promises.unlink(downloadedAssetPath);
}

// 【補足】アーカイブファイルを展開し、拡張機能のディレクトリとして使える形に整える。
// 1. extractFile() で安全に展開。2. 単一のトップレベルディレクトリに包まれていれば平坦化。
// 3. リポジトリ内に閉じたシンボリックリンクを許可した場合は、展開後のリンクを再検査。
// 4. 対応するマニフェスト（qwen-extension.json / plugin.json 等）がルートにあることを確認。
// 展開エラーは「有効な .zip / .tar.gz か確認して」という利用者向けメッセージに包み直す。
export async function extractArchiveFile(
  archivePath: string,
  destination: string,
  signal?: AbortSignal,
  options: TarArchiveSafetyOptions = {},
): Promise<void> {
  signal?.throwIfAborted();
  if (!isSupportedArchivePath(archivePath)) {
    throw new Error(
      `Unsupported archive file for extension install: ${redactUrlCredentials(archivePath)}`,
    );
  }
  try {
    await extractFile(archivePath, destination, signal, options);
    signal?.throwIfAborted();
    await flattenSingleExtensionDirectory(destination, archivePath);
    signal?.throwIfAborted();
    if (options.allowContainedSymlinks === true) {
      await assertDirectorySymlinksAreSafe(destination, signal, {
        maxExpandedBytes:
          options.enforceResourceLimits === true
            ? MAX_ARCHIVE_EXPANDED_BYTES
            : undefined,
        excludePath: archivePath,
      });
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(
      'Extension archive could not be extracted. Make sure it is a valid ' +
        `.zip or .tar.gz file. ${getErrorMessage(error)}`,
    );
  }
  signal?.throwIfAborted();
  assertExtractedArchiveContainsExtensionSource(destination);
}

// 【補足】リリースアセットから実行環境向けのものを選ぶ。命名規約は `<platform>.<arch>.*` または `<platform>.*`。
// 優先順位: OS + arch 一致 → OS のみ一致（target 指定時は別 arch 向けの名前を除外）→
// アセットが 1 つだけでどの OS 名も含まない汎用アセット。該当なしなら undefined（呼び出し側でソース tarball に切り替え）。
export function findReleaseAsset(
  assets: Asset[],
  target?: { platform: string; arch: string },
): Asset | undefined {
  const platform = target?.platform ?? os.platform();
  const arch = target?.arch ?? os.arch();

  const platformArchPrefix = `${platform}.${arch}.`;
  const platformPrefix = `${platform}.`;

  // Check for platform + architecture specific asset
  // プラットフォーム + アーキテクチャ専用のアセットを探す
  const platformArchAsset = assets.find((asset) =>
    asset.name.toLowerCase().startsWith(platformArchPrefix),
  );
  if (platformArchAsset) {
    return platformArchAsset;
  }

  // Check for platform specific asset
  // プラットフォーム専用のアセットを探す
  const platformAsset = assets.find(
    (asset) =>
      asset.name.toLowerCase().startsWith(platformPrefix) &&
      (!target ||
        !/^(?:x64|arm64|arm|ia32|ppc64|s390x|riscv64)\./.test(
          asset.name.toLowerCase().slice(platformPrefix.length),
        )),
  );
  if (platformAsset) {
    return platformAsset;
  }

  // Check for generic asset if only one is available
  // アセットが 1 つだけなら、汎用（プラットフォーム非依存）のアセットを探す
  const genericAsset = assets.find(
    (asset) =>
      !asset.name.toLowerCase().includes('darwin') &&
      !asset.name.toLowerCase().includes('linux') &&
      !asset.name.toLowerCase().includes('win32'),
  );
  if (assets.length === 1) {
    return genericAsset;
  }

  return undefined;
}

// 【補足】GitHub API 要求で追うリダイレクトの最大回数。
const MAX_API_REDIRECTS = 5;

// 【補足】GitHub API から JSON を取得する（https 限定）。npm.ts の fetchNpmJson() と同様の構造で、
// - 絶対タイムアウト（120 秒）と呼び出し元の中断シグナルを AbortSignal.any() で合成する。
// - networkPolicy があれば resolveNetworkTarget() で接続先を検査し、検査済みの lookup を使う。
// - 301/302/307/308 は最大 5 回まで再帰的に追う。https 以外へのリダイレクトは拒否し、
//   別ホストへのリダイレクトでは GITHUB_TOKEN を送らない。
// - settled フラグで finish / fail が一度だけ効くようにし、cleanup でタイマーと abort リスナーを外す。
// 【補足】本文サイズの上限チェックは無い（downloadFile() とは異なる）。
async function fetchJson<T>(
  url: string,
  signal?: AbortSignal,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
  includeGitHubToken = true,
  redirectCount = 0,
): Promise<T> {
  const timeoutError = new Error('Timed out fetching GitHub API response');
  const timeoutController = new AbortController();
  const hardDeadline = setTimeout(
    () => timeoutController.abort(timeoutError),
    ARCHIVE_DOWNLOAD_TIMEOUT_MS,
  );
  hardDeadline.unref();
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;
  const headers: { 'User-Agent': string; Authorization?: string } = {
    'User-Agent': 'gemini-cli',
  };
  const token = getGitHubToken();
  if (includeGitHubToken && token) {
    headers.Authorization = `token ${token}`;
  }
  let target;
  try {
    target = networkPolicy
      ? await resolveNetworkTarget(url, networkPolicy, requestSignal)
      : { url: new URL(url) };
    requestSignal.throwIfAborted();
  } catch (error) {
    clearTimeout(hardDeadline);
    throw requestSignal.aborted ? requestSignal.reason : error;
  }
  return await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(hardDeadline);
      requestSignal.removeEventListener('abort', onAbort);
    };
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(requestSignal.aborted ? requestSignal.reason : error);
    };
    let req: ReturnType<typeof https.get> | undefined;
    const onAbort = () => {
      req?.destroy();
      fail(requestSignal.reason);
    };
    try {
      req = https.get(
        url,
        {
          headers,
          signal: requestSignal,
          lookup: target.lookup,
          ...(target.lookup ? { agent: false } : {}),
        },
        (res) => {
          res.on('error', fail);
          if (
            res.statusCode === 301 ||
            res.statusCode === 302 ||
            res.statusCode === 307 ||
            res.statusCode === 308
          ) {
            res.resume();
            if (redirectCount >= MAX_API_REDIRECTS) {
              return fail(
                new Error('Too many redirects while fetching GitHub API data'),
              );
            }
            if (!res.headers.location) {
              return fail(
                new Error('Redirect response missing location header'),
              );
            }
            let redirectUrl: URL;
            try {
              redirectUrl = new URL(res.headers.location, url);
            } catch (error) {
              return fail(
                new Error(`Invalid redirect URL: ${getErrorMessage(error)}`),
              );
            }
            if (redirectUrl.protocol !== 'https:') {
              return fail(
                new Error(
                  `Unsupported redirect URL protocol: ${redirectUrl.protocol}`,
                ),
              );
            }
            cleanup();
            // Every hop is re-resolved against the network policy above, and
            // the token never follows a redirect to a different host.
            //
            // 日本語
            // リダイレクトのたびに、上のネットワークポリシーに照らして接続先を解決し直す。
            // また、別ホストへのリダイレクトにはトークンを決して付けない。
            fetchJson<T>(
              redirectUrl.toString(),
              signal,
              networkPolicy,
              redirectUrl.host === target.url.host ? includeGitHubToken : false,
              redirectCount + 1,
            )
              .then(finish)
              .catch(fail);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            return fail(
              new Error(`Request failed with status code ${res.statusCode}`),
            );
          }
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            try {
              finish(JSON.parse(Buffer.concat(chunks).toString()) as T);
            } catch (error) {
              fail(error);
            }
          });
        },
      );
      req.on('error', fail);
    } catch (error) {
      fail(error);
      return;
    }
    requestSignal.addEventListener('abort', onAbort, { once: true });
    if (requestSignal.aborted) {
      onAbort();
    }
  });
}

// 【補足】https の URL からファイルをダウンロードして dest に保存する。
// - リダイレクトは最大 10 回。別ホストへのリダイレクトでは GITHUB_TOKEN を外す。
// - 受信サイズが ARCHIVE_DOWNLOAD_MAX_BYTES（100 MiB）を超えたら中断する。
// - 絶対タイムアウトに加え、req.setTimeout() で無通信タイムアウトもかける。
// - 応答本文は res.pipe(file) でストリームのまま書き込み、メモリに全体を溜めない。
async function downloadFile(
  url: string,
  dest: string,
  options: {
    includeGitHubToken?: boolean;
    networkPolicy?: ExtensionInstallMetadata['networkPolicy'];
  } = { includeGitHubToken: false },
  redirectCount = 0,
  signal?: AbortSignal,
): Promise<void> {
  if (redirectCount > 10) {
    throw new Error('Too many redirects while downloading extension archive');
  }
  const timeoutError = new Error('Timed out downloading extension archive');
  const timeoutController = new AbortController();
  const hardDeadline = setTimeout(
    () => timeoutController.abort(timeoutError),
    ARCHIVE_DOWNLOAD_TIMEOUT_MS,
  );
  hardDeadline.unref();
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;
  const headers: { 'User-agent': string; Authorization?: string } = {
    'User-agent': 'gemini-cli',
  };
  const token = getGitHubToken();
  if (options.includeGitHubToken === true && token) {
    headers.Authorization = `token ${token}`;
  }
  let target;
  try {
    target = options.networkPolicy
      ? await resolveNetworkTarget(url, options.networkPolicy, requestSignal)
      : { url: new URL(url) };
    requestSignal.throwIfAborted();
  } catch (error) {
    clearTimeout(hardDeadline);
    throw requestSignal.aborted ? requestSignal.reason : error;
  }
  const parsedUrl = target.url;
  if (parsedUrl.protocol !== 'https:') {
    clearTimeout(hardDeadline);
    throw new Error(`Unsupported download URL protocol: ${parsedUrl.protocol}`);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(hardDeadline);
      requestSignal.removeEventListener('abort', onAbort);
    };
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(requestSignal.aborted ? requestSignal.reason : error);
    };
    const onAbort = () => {
      req.destroy();
      fail(requestSignal.reason);
    };
    const req = https
      .get(
        url,
        {
          headers,
          signal: requestSignal,
          lookup: target.lookup,
          ...(target.lookup ? { agent: false } : {}),
        },
        (res) => {
          if (
            res.statusCode === 301 ||
            res.statusCode === 302 ||
            res.statusCode === 307 ||
            res.statusCode === 308
          ) {
            if (!res.headers.location) {
              res.resume();
              fail(new Error('Redirect response missing location header'));
              return;
            }
            res.resume();
            let redirectUrl: URL;
            try {
              redirectUrl = new URL(res.headers.location, url);
            } catch (error) {
              fail(
                new Error(`Invalid redirect URL: ${getErrorMessage(error)}`),
              );
              return;
            }
            const redirectHost = redirectUrl.host;
            const redirectOptions =
              redirectHost === parsedUrl.host
                ? options
                : { ...options, includeGitHubToken: false };
            cleanup();
            downloadFile(
              redirectUrl.toString(),
              dest,
              redirectOptions,
              redirectCount + 1,
              signal,
            )
              .then(finish)
              .catch(fail);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            return fail(
              new Error(`Request failed with status code ${res.statusCode}`),
            );
          }
          const file = fs.createWriteStream(dest);
          let bytesWritten = 0;
          res.on('data', (chunk: Buffer) => {
            bytesWritten += chunk.length;
            if (bytesWritten > ARCHIVE_DOWNLOAD_MAX_BYTES) {
              res.destroy();
              file.destroy();
              fail(
                new Error(
                  `Extension archive download exceeded maximum size of ${ARCHIVE_DOWNLOAD_MAX_BYTES} bytes`,
                ),
              );
            }
          });
          res.on('error', (error) => {
            file.destroy();
            fail(error);
          });
          file.on('error', (error) => {
            res.destroy();
            fail(error);
          });
          res.pipe(file);
          file.on('finish', () => file.close(finish));
        },
      )
      .on('error', fail);
    if (!settled) {
      requestSignal.addEventListener('abort', onAbort, { once: true });
      if (requestSignal.aborted) {
        onAbort();
      } else {
        req.setTimeout(ARCHIVE_DOWNLOAD_TIMEOUT_MS, () => {
          req.destroy();
          fail(timeoutError);
        });
      }
    }
  });
}

// 【補足】拡張子に応じてアーカイブを展開する低レベル関数。
// - .tar.gz: 先に assertTarArchiveLinksAreSafe() で危険なリンクや資源上限を検査してから、
//   stream.pipeline でファイル読み取り → tar 展開をつなぐ（中断シグナル対応）。
// - .zip: zip-extraction.ts の extractZipArchive() に委ねる（安全性検査を含む）。
// 呼び出し元: extractArchiveFile()、managed-package-import.ts（単体 Skill の展開）。
export async function extractFile(
  file: string,
  dest: string,
  signal?: AbortSignal,
  options: TarArchiveSafetyOptions = {},
): Promise<void> {
  signal?.throwIfAborted();
  if (file.endsWith('.tar.gz')) {
    await assertTarArchiveLinksAreSafe(file, signal, options);
    signal?.throwIfAborted();
    try {
      await pipeline(
        fs.createReadStream(file),
        tar.x({
          cwd: dest,
          // The opt-in fallback intentionally treats every tar warning as a
          // failure; see docs/design/safe-archive-symlinks.md.
          // 明示的に有効化したフォールバック（シンボリックリンク許可）では、tar の警告をすべて
          // 意図的に失敗として扱う。docs/design/safe-archive-symlinks.md を参照。
          strict: options.allowContainedSymlinks === true,
        }),
        { signal },
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  } else if (file.endsWith('.zip')) {
    await extractZipArchive(file, dest, signal, options);
  } else {
    throw new Error(`Unsupported file extension for extraction: ${file}`);
  }
  signal?.throwIfAborted();
}

// 【補足】展開先のルートにマニフェストが無く、トップレベルのエントリが 2 個以下で、そのうち最初に見つかった
// ディレクトリの中にマニフェストがある場合に、中身をルートへ移動して平坦化する。
// エントリ 2 個までを許すのは、包みディレクトリの横に付随ファイルが 1 つ置かれるケースを
// 許容する意図と考えられる【推測】。ルートと中で同名ファイルが衝突する場合はエラーにする。
async function flattenSingleExtensionDirectory(
  destination: string,
  archivePath: string,
) {
  // GitHub source archives and many uploaded archives wrap content in a single
  // top-level directory. Flatten only when that directory looks like a valid
  // extension root or a compatible source that can be converted later.
  //
  // 日本語
  // GitHub のソースアーカイブや多くのアップロードされたアーカイブは、中身を単一のトップレベル
  // ディレクトリで包んでいる。そのディレクトリが有効な拡張機能のルート、または後で変換できる
  // 互換形式のソースに見える場合に限り平坦化する。
  // 【補足】アーカイブ自体が展開先に置かれている場合は、その名前をエントリ一覧から除外して数える。
  const archiveNameToIgnore = getContainedArchiveName(destination, archivePath);
  const entries = (
    await fs.promises.readdir(destination, {
      withFileTypes: true,
    })
  ).filter((entry) => entry.name !== archiveNameToIgnore);
  if (hasSupportedExtensionSourceManifest(destination)) {
    return;
  }
  if (entries.length > 2) {
    return;
  }

  const lonelyDir = entries.find((entry) => entry.isDirectory());
  if (!lonelyDir) {
    return;
  }

  const rootPath = path.join(destination, lonelyDir.name);
  if (!hasSupportedExtensionSourceManifest(rootPath)) {
    return;
  }

  const extractedDirFiles = await fs.promises.readdir(rootPath);
  for (const file of extractedDirFiles) {
    const destinationPath = path.join(destination, file);
    if (fs.existsSync(destinationPath)) {
      throw new Error(
        `Extension archive cannot be flattened because "${file}" exists at both the archive root and inside "${lonelyDir.name}".`,
      );
    }
  }
  for (const file of extractedDirFiles) {
    const destinationPath = path.join(destination, file);
    await fs.promises.rename(path.join(rootPath, file), destinationPath);
  }
  await fs.promises.rmdir(rootPath);
}

// 【補足】エラーメッセージ用に、対応マニフェストの一覧を文字列にする。
function getSupportedManifestList(): string {
  return [
    ...SUPPORTED_EXTENSION_MANIFESTS,
    `${AGENT_PLUGIN_MANIFEST} (Agent Plugins)`,
  ].join(', ');
}

// 【補足】rootPath に対応マニフェスト（Agent Plugins の plugin.json を含む）があるか。
function hasSupportedExtensionSourceManifest(rootPath: string): boolean {
  return (
    getAgentPluginSchemaStatus(rootPath) !== 'unrelated' ||
    SUPPORTED_EXTENSION_MANIFESTS.some((manifestPath) =>
      fs.existsSync(path.join(rootPath, manifestPath)),
    )
  );
}

// 【補足】展開結果のルートに対応マニフェストが無ければ、期待するファイル名を示すエラーにする。
function assertExtractedArchiveContainsExtensionSource(
  destination: string,
): void {
  if (hasSupportedExtensionSourceManifest(destination)) {
    return;
  }

  throw new Error(
    'Extension archive is missing a supported extension manifest. ' +
      `Expected one of: ${getSupportedManifestList()} at the archive root, ` +
      'or inside a single top-level extension directory.',
  );
}

// 【補足】アーカイブファイルが展開先ディレクトリの直下にある場合、そのファイル名を返す（平坦化の判定から除外するため）。
function getContainedArchiveName(
  destination: string,
  archivePath: string,
): string | undefined {
  const resolvedDestination = path.resolve(destination);
  const resolvedArchivePath = path.resolve(archivePath);
  if (path.dirname(resolvedArchivePath) === resolvedDestination) {
    return path.basename(resolvedArchivePath);
  }
  return undefined;
}

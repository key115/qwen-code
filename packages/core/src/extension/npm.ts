/**
 * npm registry support for extension installation and updates.
 *
 * 日本語
 * 拡張機能のインストールと更新のための npm レジストリ対応。
 */

// 【補足】このファイルの役割: npm パッケージとして公開された拡張機能を、npm コマンドを使わずに
// レジストリの HTTP API から直接取得・展開する。
// 1. パッケージ名を解析し（parseNpmPackageSource）、.npmrc からレジストリ URL と認証トークンを決める。
// 2. パッケージのメタデータ（JSON）を取得し、要求バージョン / dist-tag から実際のバージョンを決める。
// 3. tarball（.tgz）をダウンロードし、危険なリンクが無いか検査してから展開する。
// 主な呼び出し元: extensionManager.ts（インストール時、type='npm'）、managed-package.ts、
// github.ts の checkForExtensionUpdate()（更新確認で checkNpmUpdate() を呼ぶ）、
// marketplace.ts の parseInstallSource()（isNpmPackage() による種類判定）。
// セキュリティ面: リダイレクト先が別オリジンなら認証トークンを送らない、サイズ・時間・リダイレクト回数の上限、
// ネットワークポリシー（SSRF 対策）の適用、ログ出力時の URL 認証情報の伏せ字化。

import * as fs from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import * as path from 'node:path';
import * as os from 'node:os';
import * as tar from 'tar';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { ExtensionUpdateState } from './extensionManager.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { redactUrlCredentials } from './redaction.js';
import { clientForUrl } from './http-client.js';
import {
  assertTarArchiveLinksAreSafe,
  type TarArchiveSafetyOptions,
} from './archive-safety.js';
import { resolveNetworkTarget } from './network-policy.js';

// 【補足】各種上限値: tarball ダウンロードの絶対タイムアウト（120 秒）と最大サイズ（100 MiB）、
// メタデータ JSON の最大サイズ（10 MiB）、リダイレクトの最大回数（10 回）。
const debugLogger = createDebugLogger('EXT_NPM');
const NPM_ARCHIVE_DOWNLOAD_TIMEOUT_MS = 120_000;
const NPM_ARCHIVE_DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024;
const NPM_METADATA_MAX_BYTES = 10 * 1024 * 1024;
const NPM_MAX_REDIRECTS = 10;

// 【補足】ダウンロード結果。version は実際に解決されたバージョン（呼び出し側で releaseTag として保存される）。
export interface NpmDownloadResult {
  version: string;
  type: 'npm';
}

// 【補足】npm レジストリが返すパッケージメタデータ（packument）のうち、ここで使う部分だけを表した型。
// 'dist-tags' は latest / beta などのタグ → バージョンの対応、versions はバージョンごとの配布情報。
// 【補足】shasum は型に定義されているが、このファイルではダウンロード後の整合性検証に使っていない。
interface NpmPackageMetadata {
  'dist-tags': Record<string, string>;
  versions: Record<
    string,
    {
      dist: {
        tarball: string;
        shasum?: string;
      };
    }
  >;
}

// 【補足】Location ヘッダー（相対 URL のこともある）を現在の URL 基準で絶対 URL に解決する。
// 不正な URL なら、認証情報を伏せたメッセージで例外にする。
function resolveNpmRedirectUrl(currentUrl: string, location: string): URL {
  try {
    return new URL(location, currentUrl);
  } catch {
    throw new Error(
      `Invalid npm redirect URL: ${redactUrlCredentials(location)}`,
    );
  }
}

/**
 * Parse an npm package source string into name and optional version.
 * Examples:
 *   "@ali/openclaw-tmcp-dingtalk" → { name: "@ali/openclaw-tmcp-dingtalk" }
 *   "@ali/openclaw-tmcp-dingtalk@1.2.0" → { name: "@ali/openclaw-tmcp-dingtalk", version: "1.2.0" }
 *   "@ali/openclaw-tmcp-dingtalk@latest" → { name: "@ali/openclaw-tmcp-dingtalk", version: "latest" }
 *
 * 日本語
 * npm パッケージのソース文字列を、パッケージ名と任意のバージョンに分解する。
 * 例は上記のとおり（スコープ付き名、バージョン指定、dist-tag 指定）。
 * 【補足】正規表現の第 1 グループがパッケージ名（`@scope/name` または `name`）、
 * 第 2 グループが `@` の後ろのバージョンまたはタグ。一致しなければ例外。
 */
export function parseNpmPackageSource(source: string): {
  name: string;
  version?: string;
} {
  const match = source.match(
    /^(@[^/]+\/[^@]+|[a-zA-Z0-9-][a-zA-Z0-9_.-]*)(?:@(.+))?$/,
  );
  if (!match) {
    throw new Error(
      `Invalid npm package source: ${redactUrlCredentials(source)}`,
    );
  }
  return {
    name: match[1],
    version: match[2],
  };
}

/**
 * Check if a string looks like a scoped npm package.
 *
 * 日本語
 * 文字列がスコープ付き npm パッケージ（`@scope/name`）らしいか確認する。
 */
export function isScopedNpmPackage(source: string): boolean {
  return /^@[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(@.+)?$/.test(source);
}

// 【補足】スコープ付き、またはスコープなしの npm パッケージ名（任意で @バージョン付き）らしいかを判定する。
// スコープなし名は `/`・`\`・`:` を含まないので、owner/repo 形式やパス、URL とは区別される。
// 呼び出し元: marketplace.ts の parseInstallSource()、packages/cli/src/serve/routes/workspace-extensions.ts。
export function isNpmPackage(source: string): boolean {
  return (
    isScopedNpmPackage(source) ||
    /^[a-zA-Z0-9-][a-zA-Z0-9_.-]*(@[^/\\:@]+)?$/.test(source)
  );
}

/**
 * Resolve the npm registry URL for a package.
 *
 * Priority:
 * 1. Explicit CLI override (registryOverride parameter)
 * 2. Scoped registry from .npmrc (e.g. @ali:registry=https://...)
 * 3. Default registry from .npmrc
 * 4. Fallback: https://registry.npmjs.org/
 *
 * 日本語
 * パッケージ用の npm レジストリ URL を決める。
 *
 * 優先順位:
 * 1. CLI での明示的な上書き（registryOverride 引数）
 * 2. .npmrc のスコープ別レジストリ（例: @ali:registry=https://...）
 * 3. .npmrc の既定レジストリ
 * 4. 最終手段: https://registry.npmjs.org/
 * 【補足】.npmrc はカレントディレクトリ → ホームディレクトリの順に読み、先に見つかった値を採用する。
 * 末尾の `/` は除去して返す。npm 本体の .npmrc 解釈（環境変数展開やグローバル設定）は再現していない。
 */
export function resolveNpmRegistry(
  scope: string | undefined,
  registryOverride?: string,
): string {
  if (registryOverride) {
    return registryOverride.replace(/\/$/, '');
  }

  const npmrcPaths = [
    path.join(process.cwd(), '.npmrc'),
    path.join(os.homedir(), '.npmrc'),
  ];

  let scopedRegistry: string | undefined;
  let defaultRegistry: string | undefined;

  for (const npmrcPath of npmrcPaths) {
    try {
      const content = fs.readFileSync(npmrcPath, 'utf-8');
      const lines = content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        // Scoped registry: @scope:registry=https://...
        // スコープ別レジストリ: @scope:registry=https://...
        // 【補足】スコープ名は正規表現の特殊文字をエスケープしてから RegExp に埋め込む。
        const scopeMatch = scope
          ? trimmed.match(
              new RegExp(
                `^${scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:registry\\s*=\\s*(.+)`,
              ),
            )
          : null;
        if (scopeMatch && !scopedRegistry) {
          scopedRegistry = scopeMatch[1].trim().replace(/\/$/, '');
        }
        // Default registry: registry=https://...
        // 既定レジストリ: registry=https://...
        const defaultMatch = trimmed.match(/^registry\s*=\s*(.+)/);
        if (defaultMatch && !defaultRegistry) {
          defaultRegistry = defaultMatch[1].trim().replace(/\/$/, '');
        }
      }
    } catch {
      // .npmrc doesn't exist at this path, continue
      // このパスに .npmrc が無いので次へ進む
    }
  }

  return scopedRegistry || defaultRegistry || 'https://registry.npmjs.org';
}

/**
 * Get npm auth token for a registry.
 *
 * Priority:
 * 1. NPM_TOKEN environment variable for the configured registry origin
 * 2. Registry-specific _authToken from .npmrc
 *
 * 日本語
 * レジストリ用の npm 認証トークンを取得する。
 *
 * 優先順位:
 * 1. 設定済みレジストリのオリジンに対する NPM_TOKEN 環境変数
 * 2. .npmrc のレジストリ別 _authToken
 * 【補足】NPM_TOKEN は「.npmrc 等で設定されたレジストリ（ambientTokenRegistryUrl）」と同じオリジンへの
 * 要求にだけ使う。インストール記録に保存された別レジストリ（registryUrl）へ環境のトークンを漏らさないため。
 */
function getNpmAuthToken(
  registryUrl: string,
  ambientTokenRegistryUrl: string,
): string | undefined {
  const envToken = process.env['NPM_TOKEN'];
  if (
    envToken &&
    new URL(registryUrl).origin === new URL(ambientTokenRegistryUrl).origin
  ) {
    return envToken;
  }

  const npmrcPaths = [
    path.join(process.cwd(), '.npmrc'),
    path.join(os.homedir(), '.npmrc'),
  ];

  // Build candidate prefixes from the registry URL to match against .npmrc
  // entries. For "https://host/path/to/registry/", we try:
  //   //host/path/to/registry/
  //   //host/path/to/
  //   //host/path/
  //   //host/
  // This handles both host-only entries (//registry.npmjs.org/:_authToken=...)
  // and path-scoped entries (//pkgs.dev.azure.com/org/_packaging/feed/npm/registry/:_authToken=...)
  //
  // 日本語
  // .npmrc のエントリと照合するため、レジストリ URL から候補となる接頭辞を作る。
  // "https://host/path/to/registry/" なら、上記の順（長い方から）に試す。
  // これでホストだけのエントリ（//registry.npmjs.org/:_authToken=...）と、
  // パス付きのエントリ（//pkgs.dev.azure.com/org/_packaging/feed/npm/registry/:_authToken=...）の両方に対応できる。
  // 【補足】実際の候補文字列は先頭の `//` と末尾の `/` を除いた形（例: host/path/to/registry）で比較している。
  const parsed = new URL(registryUrl);
  const registryPrefixes: string[] = [];
  const pathSegments = parsed.pathname
    .replace(/\/$/, '')
    .split('/')
    .filter(Boolean);
  for (let i = pathSegments.length; i >= 0; i--) {
    const prefix = pathSegments.slice(0, i).join('/');
    registryPrefixes.push(`${parsed.host}${prefix ? `/${prefix}` : ''}`);
  }

  for (const npmrcPath of npmrcPaths) {
    try {
      const content = fs.readFileSync(npmrcPath, 'utf-8');
      const lines = content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        // Format: //host[/path]/:_authToken=TOKEN
        // 形式は //host[/path]/:_authToken=TOKEN となる
        const match = trimmed.match(/^\/\/(.+?)\/:_authToken\s*=\s*(.+)/);
        if (match) {
          const entryPrefix = match[1].replace(/\/$/, '');
          if (registryPrefixes.includes(entryPrefix)) {
            return match[2].trim();
          }
        }
      }
    } catch {
      // .npmrc doesn't exist at this path, continue
      // このパスに .npmrc が無いので次へ進む
    }
  }

  return undefined;
}

// 【補足】npm レジストリから JSON を取得する汎用関数。`<T>` はジェネリクス（Java と同様の型パラメータ）で、
// 呼び出し側が期待する型（NpmPackageMetadata）を指定する。ただし実行時の型検証はしない。
// - 301/302 リダイレクトは再帰呼び出しで追う（最大 NPM_MAX_REDIRECTS 回）。
//   リダイレクト先が元と同じオリジンのときだけ認証トークンを引き継ぐ（トークン漏えい防止）。
// - 200 以外はエラー、本文が NPM_METADATA_MAX_BYTES を超えたら打ち切ってエラー。
// - 中断シグナル（AbortSignal）で中断された場合は signal.reason（中断理由）で reject する。
// resolveNetworkTarget() が返す Promise の then の中で新しい Promise を作る、コールバック API の Promise 化。
function fetchNpmJson<T>(
  url: string,
  authToken?: string,
  signal?: AbortSignal,
  redirectCount = 0,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
): Promise<T> {
  signal?.throwIfAborted();
  if (redirectCount > NPM_MAX_REDIRECTS) {
    return Promise.reject(
      new Error('Too many redirects while fetching npm package metadata'),
    );
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  return resolveNetworkTarget(url, networkPolicy, signal).then(
    (target) =>
      new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const client = clientForUrl(target.url.toString());
        client
          .get(
            url,
            {
              headers,
              signal,
              lookup: target.lookup,
              ...(target.lookup ? { agent: false } : {}),
            },
            (res) => {
              res.on('error', (error) => {
                reject(signal?.aborted ? signal.reason : error);
              });
              if (res.statusCode === 301 || res.statusCode === 302) {
                if (res.headers.location) {
                  let redirectUrl: URL;
                  try {
                    redirectUrl = resolveNpmRedirectUrl(
                      url,
                      res.headers.location,
                    );
                  } catch (error) {
                    res.resume();
                    reject(error);
                    return;
                  }
                  res.resume();
                  const originalOrigin = new URL(url).origin;
                  const redirectToken =
                    redirectUrl.origin === originalOrigin
                      ? authToken
                      : undefined;
                  fetchNpmJson<T>(
                    redirectUrl.toString(),
                    redirectToken,
                    signal,
                    redirectCount + 1,
                    networkPolicy,
                  )
                    .then(resolve)
                    .catch(reject);
                  return;
                }
              }
              if (res.statusCode !== 200) {
                res.resume();
                return reject(
                  new Error(
                    `npm registry request failed with status ${res.statusCode}: ${redactUrlCredentials(url)}`,
                  ),
                );
              }
              const chunks: Buffer[] = [];
              let totalBytes = 0;
              let responseFinished = false;
              res.on('data', (chunk: Buffer) => {
                if (responseFinished) return;
                totalBytes += chunk.length;
                if (totalBytes > NPM_METADATA_MAX_BYTES) {
                  responseFinished = true;
                  res.destroy();
                  reject(
                    new Error(
                      `npm package metadata exceeded maximum size of ${NPM_METADATA_MAX_BYTES} bytes`,
                    ),
                  );
                  return;
                }
                chunks.push(chunk);
              });
              res.on('end', () => {
                if (responseFinished) return;
                responseFinished = true;
                try {
                  resolve(JSON.parse(Buffer.concat(chunks).toString()) as T);
                } catch (e) {
                  reject(
                    new Error(`Failed to parse npm registry response: ${e}`),
                  );
                }
              });
            },
          )
          .on('error', (error) => {
            reject(signal?.aborted ? signal.reason : error);
          });
      }),
  );
}

/**
 * Download a file from a URL, following redirects.
 *
 * 日本語
 * リダイレクトを追いながら URL からファイルをダウンロードする。
 * 【注意: 実装との差異】このコメントは直下の NpmDownloadContext インターフェースではなく、
 * その次の downloadNpmFileRedirect() 関数の説明になっている（位置がずれている）。
 * 【補足】NpmDownloadContext は、リダイレクトをまたいで「現在進行中の要求・応答・書き込みファイル」を共有する状態。
 * downloadNpmFile() のタイムアウト処理が、どの段階にいても進行中のものを destroy() できるようにするため。
 * requestGeneration は何番目の要求かを数え、古い要求で activeRequest を上書きしないためのカウンター。
 */
interface NpmDownloadContext {
  activeRequest?: ClientRequest;
  activeResponse?: IncomingMessage;
  activeFile?: fs.WriteStream;
  requestGeneration: number;
  timedOut: boolean;
}

// 【補足】1 回分の HTTP GET を行い、リダイレクトなら自分自身を再帰呼び出しする。
// 200 なら dest へストリーム書き込み（res.pipe(file)）し、ファイルが閉じたら resolve する。
// settled フラグで finish / fail がそれぞれ一度だけ効くようにしている（複数のエラーイベント対策）。
// 受信サイズが NPM_ARCHIVE_DOWNLOAD_MAX_BYTES を超えたら応答とファイルを破棄して失敗にする。
function downloadNpmFileRedirect(
  url: string,
  dest: string,
  context: NpmDownloadContext,
  authToken?: string,
  signal?: AbortSignal,
  redirectCount = 0,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
): Promise<void> {
  signal?.throwIfAborted();
  if (redirectCount > NPM_MAX_REDIRECTS) {
    return Promise.reject(
      new Error('Too many redirects while downloading npm package'),
    );
  }
  const headers: Record<string, string> = {};
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }

  return resolveNetworkTarget(url, networkPolicy, signal).then(
    (target) =>
      new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const client = clientForUrl(target.url.toString());
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        const requestGeneration = ++context.requestGeneration;
        const req = client
          .get(
            url,
            {
              headers,
              signal,
              lookup: target.lookup,
              ...(target.lookup ? { agent: false } : {}),
            },
            (res) => {
              if (context.timedOut) {
                res.destroy();
                return;
              }
              context.activeResponse = res;
              if (res.statusCode === 301 || res.statusCode === 302) {
                if (res.headers.location) {
                  let redirectUrl: URL;
                  try {
                    redirectUrl = resolveNpmRedirectUrl(
                      url,
                      res.headers.location,
                    );
                  } catch (error) {
                    res.destroy();
                    context.activeResponse = undefined;
                    fail(error);
                    return;
                  }
                  const originalOrigin = new URL(url).origin;
                  const redirectToken =
                    redirectUrl.origin === originalOrigin
                      ? authToken
                      : undefined;
                  res.destroy();
                  context.activeResponse = undefined;
                  downloadNpmFileRedirect(
                    redirectUrl.toString(),
                    dest,
                    context,
                    redirectToken,
                    signal,
                    redirectCount + 1,
                    networkPolicy,
                  )
                    .then(finish)
                    .catch(fail);
                  return;
                }
              }
              if (res.statusCode !== 200) {
                res.destroy();
                context.activeResponse = undefined;
                fail(
                  new Error(
                    `Failed to download npm tarball: status ${res.statusCode}`,
                  ),
                );
                return;
              }
              const file = fs.createWriteStream(dest);
              context.activeFile = file;
              let bytesWritten = 0;
              res.on('data', (chunk: Buffer) => {
                bytesWritten += chunk.length;
                if (bytesWritten > NPM_ARCHIVE_DOWNLOAD_MAX_BYTES) {
                  res.destroy();
                  file.destroy();
                  fail(
                    new Error(
                      `npm extension archive download exceeded maximum size of ${NPM_ARCHIVE_DOWNLOAD_MAX_BYTES} bytes`,
                    ),
                  );
                  return;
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
          .on('error', (error) => {
            fail(signal?.aborted ? signal.reason : error);
          });
        if (requestGeneration === context.requestGeneration) {
          context.activeRequest = req;
        }
      }),
  );
}

// 【補足】tarball のダウンロード全体に絶対タイムアウト（120 秒）をかけるラッパー。
// AbortSignal.any() で「呼び出し元の中断シグナル」と「タイムアウト用シグナル」を合成し、どちらでも中断できるようにする。
// タイムアウト時は context 経由で進行中の要求・応答・ファイルをすべて破棄する。
function downloadNpmFile(
  url: string,
  dest: string,
  authToken?: string,
  signal?: AbortSignal,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
): Promise<void> {
  const context: NpmDownloadContext = {
    requestGeneration: 0,
    timedOut: false,
  };
  const timeoutController = new AbortController();
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardDeadline);
      resolve();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardDeadline);
      reject(error);
    };
    const hardDeadline = setTimeout(() => {
      context.timedOut = true;
      const error = new Error(
        `npm tarball download timed out after ${NPM_ARCHIVE_DOWNLOAD_TIMEOUT_MS}ms`,
      );
      timeoutController.abort(error);
      fail(error);
      context.activeRequest?.destroy();
      context.activeResponse?.destroy();
      context.activeFile?.destroy();
    }, NPM_ARCHIVE_DOWNLOAD_TIMEOUT_MS);
    hardDeadline.unref();
    downloadNpmFileRedirect(
      url,
      dest,
      context,
      authToken,
      requestSignal,
      0,
      networkPolicy,
    )
      .then(finish)
      .catch(fail);
  });
}

/**
 * Download and extract an extension from an npm registry.
 *
 * 日本語
 * npm レジストリから拡張機能をダウンロードして展開する。
 * 【補足】installMetadata.registryUrl を書き換える副作用がある（後の更新確認で同じレジストリを使うため）。
 * archiveSafety は archive-safety.ts の展開前チェックの設定（Managed パッケージでは資源上限も強制する）。
 */
export async function downloadFromNpmRegistry(
  installMetadata: ExtensionInstallMetadata,
  destination: string,
  signal?: AbortSignal,
  archiveSafety: TarArchiveSafetyOptions = {},
): Promise<NpmDownloadResult> {
  const { name, version: requestedVersion } = parseNpmPackageSource(
    installMetadata.source,
  );
  const scope = name.startsWith('@') ? name.split('/')[0] : undefined;
  const configuredRegistryUrl = resolveNpmRegistry(scope, undefined);
  const registryUrl = installMetadata.registryUrl || configuredRegistryUrl;

  // Store resolved registry for future update checks
  // 解決したレジストリを、今後の更新確認のために保存する
  installMetadata.registryUrl = registryUrl;

  const authToken = getNpmAuthToken(registryUrl, configuredRegistryUrl);

  // Fetch package metadata
  // パッケージのメタデータを取得する
  // 【補足】スコープ付き名の `/` は `%2f` にエンコードする（npm レジストリ API の慣習）。
  const encodedName = name.replaceAll('/', '%2f');
  const metadataUrl = `${registryUrl}/${encodedName}`;
  debugLogger.debug(
    `Fetching npm package metadata from ${redactUrlCredentials(metadataUrl)}`,
  );

  const metadata = await fetchNpmJson<NpmPackageMetadata>(
    metadataUrl,
    authToken,
    signal,
    0,
    installMetadata.networkPolicy,
  );

  // Resolve version
  // バージョンを解決する
  // 【補足】要求がバージョン番号ならそのまま、dist-tag（beta 等）ならタグが指すバージョン、
  // 未指定または 'latest' なら latest タグのバージョンを使う。
  let resolvedVersion: string;
  if (requestedVersion && requestedVersion !== 'latest') {
    if (metadata.versions[requestedVersion]) {
      resolvedVersion = requestedVersion;
    } else if (metadata['dist-tags'][requestedVersion]) {
      resolvedVersion = metadata['dist-tags'][requestedVersion];
    } else {
      throw new Error(
        `Version "${requestedVersion}" not found for package ${name}`,
      );
    }
  } else {
    resolvedVersion = metadata['dist-tags']['latest'];
    if (!resolvedVersion) {
      throw new Error(`No "latest" dist-tag found for package ${name}`);
    }
  }

  const versionData = metadata.versions[resolvedVersion];
  if (!versionData) {
    throw new Error(
      `Version data for "${resolvedVersion}" not found for package ${name}`,
    );
  }

  const tarballUrl = versionData.dist.tarball;
  debugLogger.debug(
    `Downloading ${name}@${resolvedVersion} from ${redactUrlCredentials(tarballUrl)}`,
  );

  // Only send auth token if the tarball is hosted on the same registry host.
  // Private registries often point dist.tarball at a CDN on a different domain;
  // forwarding the registry token there would leak credentials.
  //
  // 日本語
  // tarball がレジストリと同じホストにある場合だけ認証トークンを送る。
  // プライベートレジストリでは dist.tarball が別ドメインの CDN を指すことが多く、
  // そこへレジストリのトークンを転送すると認証情報が漏れてしまう。
  const registryHost = new URL(registryUrl).host;
  const tarballHost = new URL(tarballUrl).host;
  const tarballAuthToken = tarballHost === registryHost ? authToken : undefined;

  // Download tarball
  // tarball をダウンロードする
  const tarballPath = path.join(destination, 'package.tgz');
  await downloadNpmFile(
    tarballUrl,
    tarballPath,
    tarballAuthToken,
    signal,
    installMetadata.networkPolicy,
  );
  signal?.throwIfAborted();

  // Extract tarball
  // tarball を展開する
  // 【補足】展開前に assertTarArchiveLinksAreSafe() で、展開先の外を指すシンボリックリンク／ハードリンク等が
  // 無いか検査する（tar 展開によるパストラバーサル対策）。
  await assertTarArchiveLinksAreSafe(tarballPath, signal, archiveSafety);
  signal?.throwIfAborted();
  await tar.x({
    file: tarballPath,
    cwd: destination,
  });
  signal?.throwIfAborted();

  // npm tarballs contain a `package/` wrapper directory — flatten it
  // npm の tarball は `package/` というラッパーディレクトリを含むので、平坦化する（中身を一段上に移す）
  const packageDir = path.join(destination, 'package');
  if (fs.existsSync(packageDir)) {
    const entries = await fs.promises.readdir(packageDir);
    for (const entry of entries) {
      signal?.throwIfAborted();
      await fs.promises.rename(
        path.join(packageDir, entry),
        path.join(destination, entry),
      );
    }
    signal?.throwIfAborted();
    await fs.promises.rmdir(packageDir);
  }

  // Clean up tarball
  // tarball を削除する
  signal?.throwIfAborted();
  await fs.promises.unlink(tarballPath);

  debugLogger.debug(
    `Successfully extracted ${name}@${resolvedVersion} to ${destination}`,
  );

  return {
    version: resolvedVersion,
    type: 'npm',
  };
}

/**
 * Check if an npm-installed extension has an update available.
 *
 * 日本語
 * npm からインストールした拡張機能に更新があるか確認する。
 * 【補足】インストール時に保存した releaseTag（実際にインストールしたバージョン）と、
 * 追従対象の dist-tag が指す最新バージョンを比較する。どんな例外も ERROR 状態として返し、
 * 呼び出し元（github.ts の checkForExtensionUpdate()）に例外を伝えない。ただし中断（abort）だけは再送出する。
 */
export async function checkNpmUpdate(
  installMetadata: ExtensionInstallMetadata,
  signal?: AbortSignal,
): Promise<ExtensionUpdateState> {
  try {
    const { name } = parseNpmPackageSource(installMetadata.source);
    const scope = name.startsWith('@') ? name.split('/')[0] : undefined;
    const configuredRegistryUrl = resolveNpmRegistry(scope, undefined);
    const registryUrl = installMetadata.registryUrl || configuredRegistryUrl;
    const authToken = getNpmAuthToken(registryUrl, configuredRegistryUrl);

    const encodedName = name.replaceAll('/', '%2f');
    const metadataUrl = `${registryUrl}/${encodedName}`;
    const metadata = await fetchNpmJson<NpmPackageMetadata>(
      metadataUrl,
      authToken,
      signal,
      0,
      installMetadata.networkPolicy,
    );

    const { version: requestedVersion } = parseNpmPackageSource(
      installMetadata.source,
    );

    // If pinned to an exact version, it's always up-to-date
    // 特定のバージョンに固定されていれば、常に最新とみなす
    if (
      requestedVersion &&
      requestedVersion !== 'latest' &&
      !metadata['dist-tags'][requestedVersion]
    ) {
      return ExtensionUpdateState.UP_TO_DATE;
    }

    // Resolve the target dist-tag (default: "latest")
    // 追従する dist-tag を決める（既定は "latest"）
    const targetTag =
      requestedVersion && metadata['dist-tags'][requestedVersion]
        ? requestedVersion
        : 'latest';
    const targetVersion = metadata['dist-tags'][targetTag];
    if (!targetVersion) {
      debugLogger.error(`No "${targetTag}" dist-tag found for package ${name}`);
      return ExtensionUpdateState.ERROR;
    }

    if (targetVersion !== installMetadata.releaseTag) {
      return ExtensionUpdateState.UPDATE_AVAILABLE;
    }
    return ExtensionUpdateState.UP_TO_DATE;
  } catch (error) {
    signal?.throwIfAborted();
    debugLogger.error(
      `Failed to check npm update for "${redactUrlCredentials(installMetadata.source)}": ${redactUrlCredentials(String(error))}`,
    );
    return ExtensionUpdateState.ERROR;
  }
}

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能のインストール元文字列（ユーザーが `qwen extensions install <source>` 等に
// 渡す値）を解析して ExtensionInstallMetadata（type: local / git / npm / archive-url など）に変換する。
// あわせて Claude 形式のマーケットプレイス定義（`.claude-plugin/marketplace.json`）をローカルや GitHub から取得する。
// 主な呼び出し元:
// - parseInstallSource(): packages/cli/src/commands/extensions/install.ts、
//   packages/cli/src/ui/commands/extensionsCommand.ts、extensionManager.ts、
//   packages/cli/src/serve/routes/workspace-extensions.ts
// - loadMarketplaceConfigFromSource(): extensionManager.ts、sourceRegistry.ts（マーケットプレイス一覧 / Discover 画面）
// ネットワーク取得はタイムアウト・サイズ上限・ネットワークポリシー（SSRF 対策）付きで、失敗時は null を返す設計。

import type { ExtensionConfig } from './extensionManager.js';
import type { ExtensionInstallMetadata } from '../config/config.js';
import type { ClaudeMarketplaceConfig } from './claude-converter.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { stat } from 'node:fs/promises';
import {
  isArchiveShapedUrl,
  isSupportedArchiveUrl,
  parseGitHubRepoForReleases,
} from './github.js';
import { isNpmPackage } from './npm.js';
import { redactUrlCredentials } from './redaction.js';
import { clientForUrl } from './http-client.js';
import { resolveNetworkTarget } from './network-policy.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';

// 【補足】デバッグログ用のロガー（タグ EXT_MARKETPLACE）。
const debugLogger = createDebugLogger('EXT_MARKETPLACE');

// 【補足】以下 2 つのインターフェースは、調査時点ではこのファイル以外から参照されていない（未使用の型）【推測】。

export interface MarketplaceInstallOptions {
  marketplaceUrl: string;
  pluginName: string;
  tempDir: string;
  requestConsent: (consent: string) => Promise<boolean>;
}

export interface MarketplaceInstallResult {
  config: ExtensionConfig;
  sourcePath: string;
  installMetadata: ExtensionInstallMetadata;
}

/**
 * Parse the install source string into repo and optional pluginName.
 * Format: <repo>:<pluginName> where pluginName is optional
 * The colon separator is only treated as a pluginName delimiter when:
 * - It's not part of a URL scheme (http://, https://, git@, sso://)
 * - It appears after the repo portion
 *
 * 日本語
 * インストール元文字列をリポジトリ部分と任意の pluginName に分解する。
 * 形式: <repo>:<pluginName>（pluginName は省略可）
 * コロンを pluginName の区切りとして扱うのは次の場合だけ:
 * - URL スキーム（http://, https://, git@, sso://）の一部ではない
 * - リポジトリ部分より後ろに現れる
 * 【補足】例: `https://github.com/o/r:my-plugin` → repo=`https://github.com/o/r`, pluginName=`my-plugin`。
 * `https://host:8080/x` のように数字で始まる部分はポート番号とみなし区切りにしない。
 * pluginName はマーケットプレイス（複数プラグインを含むリポジトリ）から 1 つを選ぶために使う。
 */
function parseSourceAndPluginName(source: string): {
  repo: string;
  pluginName?: string;
} {
  // Check if source contains a colon that could be a pluginName separator
  // We need to handle URL schemes that contain colons
  //
  // 日本語
  // source に pluginName の区切りになりうるコロンが含まれるか確認する。
  // コロンを含む URL スキームを考慮する必要がある。
  const urlSchemes = ['http://', 'https://', 'git@', 'sso://'];
  // URL schemes are case-insensitive, so match against a lowercased copy while
  // slicing from the original. Offsets stay valid because casing never changes length.
  //
  // 日本語
  // URL スキームは大文字小文字を区別しないので、小文字化したコピーで照合し、切り出しは元の文字列から行う。
  // 大文字小文字の変換で長さは変わらないので、位置（オフセット）はそのまま有効。
  const lowerSource = source.toLowerCase();

  let repoEndIndex = source.length;
  let hasPluginName = false;

  // For URLs, find the last colon after the scheme
  // URL の場合は、スキームより後ろにある最後のコロンを探す
  for (const scheme of urlSchemes) {
    if (lowerSource.startsWith(scheme)) {
      const afterScheme = source.substring(scheme.length);
      const lastColonIndex = afterScheme.lastIndexOf(':');
      if (lastColonIndex !== -1) {
        // Check if what follows the colon looks like a pluginName (not a port number or path)
        // コロンの後ろが pluginName らしいか（ポート番号やパスでないか）を確認する
        const potentialPluginName = afterScheme.substring(lastColonIndex + 1);
        // Plugin name should not contain '/' and should not be a number (port)
        // プラグイン名は '/' を含まず、数値（ポート番号）であってはならない
        // 【補足】実装の正規表現 /^\d+/ は「数字で始まる」かを見ているので、`8080abc` のような名前も区切りとみなさない。
        // 【補足】git@github.com:owner/repo.git の `:` の後ろは '/' を含むので区切りとはみなされない。
        if (
          potentialPluginName &&
          !potentialPluginName.includes('/') &&
          !/^\d+/.test(potentialPluginName)
        ) {
          repoEndIndex = scheme.length + lastColonIndex;
          hasPluginName = true;
        }
      }
      break;
    }
  }

  // For non-URL sources (local paths or owner/repo format)
  // URL でないソース（ローカルパスや owner/repo 形式）の場合
  if (
    repoEndIndex === source.length &&
    !urlSchemes.some((s) => lowerSource.startsWith(s))
  ) {
    const lastColonIndex = source.lastIndexOf(':');
    // On Windows, avoid treating drive letter as pluginName separator (e.g., C:\path)
    // Windows ではドライブ文字（例: C:\path）のコロンを pluginName の区切りとして扱わない
    // 【補足】インデックス 1 のコロン（`C:`）を除外するため `> 1` で判定している。
    if (lastColonIndex > 1) {
      repoEndIndex = lastColonIndex;
      hasPluginName = true;
    }
  }

  if (hasPluginName) {
    return {
      repo: source.substring(0, repoEndIndex),
      pluginName: source.substring(repoEndIndex + 1),
    };
  }

  return { repo: source };
}

/**
 * Check if a string matches the owner/repo format (e.g., "anthropics/skills")
 *
 * 日本語
 * 文字列が owner/repo 形式（例: "anthropics/skills"）に一致するか確認する。
 */
function isOwnerRepoFormat(source: string): boolean {
  // owner/repo format: word/word, no slashes before, no protocol
  // owner/repo 形式: 単語/単語 で、前にスラッシュもプロトコルも無い
  const ownerRepoRegex = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
  return ownerRepoRegex.test(source);
}

/**
 * Convert owner/repo format to GitHub HTTPS URL
 *
 * 日本語
 * owner/repo 形式を GitHub の HTTPS URL に変換する。
 */
function convertOwnerRepoToGitHubUrl(ownerRepo: string): string {
  return `https://github.com/${ownerRepo}`;
}

/**
 * Check if source is a git URL
 *
 * 日本語
 * ソースが git の URL か確認する。
 * 【補足】http(s) の URL はすべて git 扱いになるので、アーカイブ URL の判定はこれより先に行う必要がある
 * （parseInstallSource() で isSupportedArchiveUrl() を先に評価している理由）。
 */
function isGitUrl(source: string): boolean {
  // URL schemes are case-insensitive (e.g. HTTPS://...), so compare lowercased.
  // URL スキームは大文字小文字を区別しない（例: HTTPS://...）ので、小文字化して比較する。
  const lower = source.toLowerCase();
  return (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('git@') ||
    lower.startsWith('sso://')
  );
}

/** Max time to wait for a single marketplace network request. （マーケットプレイスへの 1 回のネットワーク要求で待つ最大時間） */
const MARKETPLACE_FETCH_TIMEOUT_MS = 10000;

/** Max marketplace response body. A marketplace.json is tiny; this guards
 * against a hostile source streaming unbounded data to exhaust memory.
 *
 * 日本語
 * マーケットプレイス応答本文の最大サイズ。marketplace.json はごく小さいので、
 * 悪意あるソースが際限なくデータを送り続けてメモリを使い果たすのを防ぐための上限。 */
const MARKETPLACE_MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Fetch content from a URL. Resolves to null on non-200, error, timeout, or
 * oversized body so a slow/unreachable/hostile marketplace can never hang
 * discovery indefinitely or exhaust process memory.
 *
 * 日本語
 * URL から内容を取得する。200 以外・エラー・タイムアウト・本文サイズ超過のときは null で解決する
 * （例外を投げない）。これにより、遅い・到達不能・悪意あるマーケットプレイスが一覧取得を無期限に止めたり、
 * プロセスのメモリを使い果たしたりできない。
 * 【補足】処理の流れ:
 * 1. 絶対期限のタイマー（hardDeadline）を開始。期限が来たら AbortController で中断し null で終える。
 * 2. resolveNetworkTarget() でネットワークポリシーを適用（'public' なら非公開 IP を拒否する lookup を得る）。
 * 3. http/https の get() で要求し、200 のときだけ本文をチャンク単位で集める。
 * 4. done() は一度だけ resolve するためのガード（settled フラグ）。複数のイベントから呼ばれても安全。
 * Promise をコールバック型 API（Node.js の http）にかぶせる典型的な書き方になっている。
 */
async function fetchUrl(
  url: string,
  headers: Record<string, string>,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
): Promise<string | null> {
  const deadlineController = new AbortController();
  let req: ClientRequest | undefined;
  let finish: ((value: string | null) => void) | undefined;
  // `req.setTimeout` only fires on socket inactivity and resets on every
  // chunk, so the absolute deadline must start before DNS resolution.
  //
  // 日本語
  // `req.setTimeout` はソケットが無通信のときだけ発火し、チャンクを受け取るたびにリセットされる。
  // そのため絶対的な期限は DNS 解決より前に開始しなければならない。
  // 【補足】unref() により、このタイマーだけが残っていてもプロセス終了を妨げない。
  const hardDeadline = setTimeout(() => {
    deadlineController.abort(
      new Error(
        `Marketplace request timed out after ${MARKETPLACE_FETCH_TIMEOUT_MS}ms`,
      ),
    );
    req?.destroy();
    finish?.(null);
  }, MARKETPLACE_FETCH_TIMEOUT_MS);
  hardDeadline.unref();
  let target;
  try {
    target = await resolveNetworkTarget(
      url,
      networkPolicy,
      deadlineController.signal,
    );
    deadlineController.signal.throwIfAborted();
  } catch (error) {
    clearTimeout(hardDeadline);
    debugLogger.debug(
      `Failed to resolve marketplace network target: ${redactUrlCredentials(getErrorMessage(error))}`,
    );
    return null;
  }
  return new Promise((resolve) => {
    let client: ReturnType<typeof clientForUrl>;
    try {
      client = clientForUrl(target.url.toString());
    } catch {
      clearTimeout(hardDeadline);
      resolve(null);
      return;
    }

    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardDeadline);
      resolve(value);
    };
    finish = done;

    const onResponse = (res: IncomingMessage) => {
      if (res.statusCode !== 200) {
        res.resume(); // drain so the socket can be freed （本文を読み捨ててソケットを解放できるようにする）
        done(null);
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MARKETPLACE_MAX_BODY_BYTES) {
          req?.destroy();
          done(null);
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(Buffer.concat(chunks).toString()));
      res.on('error', () => done(null));
    };

    // 【補足】target.lookup があれば（ネットワークポリシー適用時）、検査済みの名前解決関数を使わせ、
    // agent: false で接続プール（keep-alive）を使わない。プール済み接続経由で検査を回避されないため【推測】。
    try {
      req = client.get(
        url,
        {
          headers,
          signal: deadlineController.signal,
          ...(target.lookup
            ? { lookup: target.lookup, agent: false as const }
            : {}),
        },
        onResponse,
      );
    } catch {
      done(null);
      return;
    }
    req.on('error', () => done(null));
    req.setTimeout(MARKETPLACE_FETCH_TIMEOUT_MS, () => {
      req?.destroy();
      done(null);
    });
  });
}

/**
 * Fetch marketplace config from GitHub repository.
 * Primary: GitHub API (supports private repos with token)
 * Fallback: raw.githubusercontent.com (no rate limit for public repos)
 *
 * 日本語
 * GitHub リポジトリからマーケットプレイス設定を取得する。
 * 第一手段: GitHub API（トークンがあればプライベートリポジトリにも対応）
 * 代替手段: raw.githubusercontent.com（公開リポジトリならレート制限なし）
 * 【補足】環境変数 GITHUB_TOKEN があれば Authorization ヘッダーに付ける。取得や JSON 解析に失敗したら null。
 * JSON の形は型アサーション（as）で信用しているだけで、スキーマ検証はしていない。
 */
async function fetchGitHubMarketplaceConfig(
  owner: string,
  repo: string,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
): Promise<ClaudeMarketplaceConfig | null> {
  const token = process.env['GITHUB_TOKEN'];

  // Primary: GitHub API (works for private repos, but has rate limits)
  // 第一手段: GitHub API（プライベートリポジトリでも動くがレート制限がある）
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/.claude-plugin/marketplace.json`;
  const apiHeaders: Record<string, string> = {
    'User-Agent': 'qwen-code',
    Accept: 'application/vnd.github.v3.raw',
  };
  if (token) {
    apiHeaders['Authorization'] = `token ${token}`;
  }

  let content = await fetchUrl(apiUrl, apiHeaders, networkPolicy);

  // Fallback: raw.githubusercontent.com (no rate limit, public repos only)
  // 代替手段: raw.githubusercontent.com（レート制限なし、公開リポジトリのみ）
  if (!content) {
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/.claude-plugin/marketplace.json`;
    const rawHeaders: Record<string, string> = {
      'User-Agent': 'qwen-code',
    };
    content = await fetchUrl(rawUrl, rawHeaders, networkPolicy);
  }

  if (!content) {
    return null;
  }

  try {
    return JSON.parse(content) as ClaudeMarketplaceConfig;
  } catch {
    return null;
  }
}

/**
 * Read marketplace config from local path
 *
 * 日本語
 * ローカルパスからマーケットプレイス設定（.claude-plugin/marketplace.json）を読む。無い・壊れていれば null。
 */
async function readLocalMarketplaceConfig(
  localPath: string,
): Promise<ClaudeMarketplaceConfig | null> {
  const marketplaceConfigPath = path.join(
    localPath,
    '.claude-plugin',
    'marketplace.json',
  );
  try {
    const content = await fs.promises.readFile(marketplaceConfigPath, 'utf-8');
    return JSON.parse(content) as ClaudeMarketplaceConfig;
  } catch {
    return null;
  }
}

// 【補足】cwd 基準で source を絶対パスにし、それが実在すればその絶対パスを、そうでなければ元の文字列を返す。
// cwd 未指定なら何もしない。相対パス指定のローカル拡張機能を、プロセスのカレントディレクトリでなく
// 指定ディレクトリ基準で解決するために使う（呼び出し元: extensionManager.ts、sourceRegistry.ts）。
export async function resolveExistingLocalExtensionSource(
  source: string,
  cwd?: string,
): Promise<string> {
  if (cwd === undefined) return source;
  const candidate = path.resolve(cwd, source);
  try {
    await stat(candidate);
    return candidate;
  } catch {
    return source;
  }
}

/**
 * Loads a Claude-format marketplace config (`.claude-plugin/marketplace.json`)
 * from any supported source string, without installing anything. Used by the
 * marketplace registry / Discover view to enumerate installable plugins.
 *
 * Supported sources:
 * - Local directory containing `.claude-plugin/marketplace.json`
 * - Local path directly to a `marketplace.json` file
 * - `owner/repo`, `https://github.com/owner/repo`, `git@github.com:owner/repo.git`
 * - Arbitrary `http(s)://host/.../marketplace.json` returning the JSON document
 *
 * Returns `null` when no marketplace config can be resolved.
 *
 * 日本語
 * サポートする任意のソース文字列から、Claude 形式のマーケットプレイス設定
 * （`.claude-plugin/marketplace.json`）を読み込む。何もインストールしない。
 * マーケットプレイスのレジストリや Discover 画面で、インストール可能なプラグインを列挙するのに使う。
 *
 * 対応するソース:
 * - `.claude-plugin/marketplace.json` を含むローカルディレクトリ
 * - `marketplace.json` ファイルを直接指すローカルパス
 * - `owner/repo`、`https://github.com/owner/repo`、`git@github.com:owner/repo.git`
 * - JSON 文書を返す任意の `http(s)://host/.../marketplace.json`
 *
 * マーケットプレイス設定を解決できなければ `null` を返す。
 */
export async function loadMarketplaceConfigFromSource(
  source: string,
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'],
  cwd?: string,
): Promise<ClaudeMarketplaceConfig | null> {
  const trimmed = source.trim();
  const localSource = cwd === undefined ? trimmed : path.resolve(cwd, trimmed);
  const lowerTrimmed = trimmed.toLowerCase();

  // Priority 1: local path (directory with .claude-plugin/marketplace.json,
  // or a direct marketplace.json file).
  // 優先度 1: ローカルパス（.claude-plugin/marketplace.json を含むディレクトリ、
  // または marketplace.json ファイルそのもの）。
  try {
    const stats = await stat(localSource);
    if (stats.isDirectory()) {
      return await readLocalMarketplaceConfig(localSource);
    }
    if (stats.isFile()) {
      try {
        const content = await fs.promises.readFile(localSource, 'utf-8');
        return JSON.parse(content) as ClaudeMarketplaceConfig;
      } catch {
        return null;
      }
    }
  } catch {
    // Not a local path; continue.
    // ローカルパスではないので次へ進む。
  }

  // Priority 2: http(s) URL — try GitHub repo first, then a direct JSON doc.
  // 優先度 2: http(s) URL — まず GitHub リポジトリとして試し、だめなら JSON 文書として直接取得する。
  if (
    lowerTrimmed.startsWith('http://') ||
    lowerTrimmed.startsWith('https://')
  ) {
    try {
      const { owner, repo } = parseGitHubRepoForReleases(trimmed);
      const ghConfig = await fetchGitHubMarketplaceConfig(
        owner,
        repo,
        networkPolicy,
      );
      if (ghConfig) {
        return ghConfig;
      }
    } catch {
      // Not a github.com repo URL — fall through to direct-JSON fetch.
      // github.com のリポジトリ URL ではない — JSON の直接取得へ進む。
    }
    const content = await fetchUrl(
      trimmed,
      { 'User-Agent': 'qwen-code' },
      networkPolicy,
    );
    if (!content) {
      return null;
    }
    try {
      return JSON.parse(content) as ClaudeMarketplaceConfig;
    } catch {
      return null;
    }
  }

  // Priority 3: ssh/sso git URLs -> resolve owner/repo via github.
  // 優先度 3: ssh/sso の git URL -> GitHub として owner/repo を解決する。
  if (lowerTrimmed.startsWith('git@') || lowerTrimmed.startsWith('sso://')) {
    // `git@github.com:owner/repo(.git)` isn't a parseable URL, so extract
    // owner/repo directly before falling back to the URL-based parser.
    // `git@github.com:owner/repo(.git)` は URL として解析できないので、
    // URL ベースのパーサーに頼る前に owner/repo を直接取り出す。
    const sshMatch = trimmed.match(
      /^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/i,
    );
    if (sshMatch) {
      return fetchGitHubMarketplaceConfig(
        sshMatch[1],
        sshMatch[2],
        networkPolicy,
      );
    }
    try {
      const { owner, repo } = parseGitHubRepoForReleases(trimmed);
      return await fetchGitHubMarketplaceConfig(owner, repo, networkPolicy);
    } catch {
      return null;
    }
  }

  // Priority 4: owner/repo shorthand.
  // 優先度 4: owner/repo の短縮形。
  if (isOwnerRepoFormat(trimmed)) {
    const [owner, repo] = trimmed.split('/');
    return await fetchGitHubMarketplaceConfig(owner, repo, networkPolicy);
  }

  return null;
}

/**
 * Thrown by {@link parseInstallSource} when an archive URL is served over an
 * insecure scheme. Typed so consumers (e.g. `ExtensionManager.addSource`) can
 * rethrow the policy reason without pattern-matching the message text.
 *
 * 日本語
 * アーカイブ URL が安全でないスキーム（http://）で提供されているときに {@link parseInstallSource} が投げる。
 * 専用の型にしてあるので、利用側（例: `ExtensionManager.addSource`）はメッセージ文字列を
 * パターンマッチせずに、ポリシー上の理由として再送出できる。
 */
export class InsecureArchiveUrlError extends Error {}

// 【補足】インストール元文字列を ExtensionInstallMetadata に変換する中心関数。
// 判定の優先順位: ローカルパス（実在）→ https アーカイブ URL → git URL → npm パッケージ → owner/repo（GitHub）。
// git / owner/repo / ローカルの場合はマーケットプレイス定義も探し、見つかれば marketplaceConfig と
// originSource='Claude' を付ける（後続の extensionManager.ts のインストール処理で、pluginName 未指定なら
// requestChoicePlugin() でどのプラグインを入れるか選ばせるのに使われる）。
// options.cwd があれば相対ローカルパスをそのディレクトリ基準で解決する。
// どれにも当てはまらなければ（認証情報を伏せた）エラーを投げる。
export async function parseInstallSource(
  source: string,
  options: {
    networkPolicy?: ExtensionInstallMetadata['networkPolicy'];
    cwd?: string;
  } = {},
): Promise<ExtensionInstallMetadata> {
  // Step 1: Parse source into repo and optional pluginName
  // 手順 1: ソースを repo と任意の pluginName に分解する
  const { repo, pluginName } = parseSourceAndPluginName(source);
  const localRepo =
    options.cwd === undefined ? repo : path.resolve(options.cwd, repo);

  let installMetadata: ExtensionInstallMetadata;
  let repoSource = repo;
  let marketplaceConfig: ClaudeMarketplaceConfig | null = null;

  // Step 2: Determine repo type with correct priority order
  // Priority 1: Check if it's a local path that exists
  //
  // 日本語
  // 手順 2: 正しい優先順位で repo の種類を判定する
  // 優先度 1: 実在するローカルパスか確認する
  let isLocalPath = false;
  try {
    await stat(localRepo);
    isLocalPath = true;
  } catch {
    // Not a local path or doesn't exist, continue with other checks
    // ローカルパスでないか存在しないので、他の判定を続ける
  }

  if (isLocalPath) {
    // Local path exists
    // ローカルパスが存在する
    installMetadata = {
      source: localRepo,
      type: 'local',
      pluginName,
    };

    // Try to read marketplace config from local path
    // ローカルパスからマーケットプレイス設定の読み込みを試みる
    marketplaceConfig = await readLocalMarketplaceConfig(localRepo);
  } else if (isSupportedArchiveUrl(repo)) {
    installMetadata = {
      source: repoSource,
      type: 'archive-url',
      pluginName,
    };
  } else if (isGitUrl(repo)) {
    // Priority 2: Git URL (http://, https://, git@, sso://)
    //
    // Archive downloads are restricted to https:// (see isSupportedArchiveUrl),
    // but isGitUrl also accepts plain http://. Without this guard an archive
    // link served over http:// falls through to the git path and later fails
    // with a confusing "Failed to clone Git repository" error for what is a
    // plain archive file (see #10741/#10742).
    //
    // 日本語
    // 優先度 2: Git URL（http://, https://, git@, sso://）
    //
    // アーカイブのダウンロードは https:// に限定されている（isSupportedArchiveUrl を参照）が、
    // isGitUrl は素の http:// も受け付ける。このガードが無いと、http:// で提供されたアーカイブのリンクが
    // git の経路に流れ込み、ただのアーカイブファイルなのに分かりにくい
    // "Failed to clone Git repository" エラーで後から失敗してしまう（#10741/#10742 を参照）。
    if (repo.toLowerCase().startsWith('http://') && isArchiveShapedUrl(repo)) {
      // isArchiveShapedUrl parses defensively (returns false on unparseable
      // URLs) and shares its URL→pathname derivation with isSupportedArchiveUrl
      // above, so the archive-vs-git classification and the insecure-scheme
      // rejection can never drift apart. A genuine Git remote whose name ends
      // in an archive extension also lands here — the error names the git@
      // remote / local-path remedies for that case.
      //
      // 日本語
      // isArchiveShapedUrl は防御的に解析し（解析できない URL では false を返す）、URL からパス名を
      // 導く処理を上の isSupportedArchiveUrl と共有している。そのため「アーカイブか git か」の分類と
      // 安全でないスキームの拒否が食い違うことはない。名前がアーカイブ拡張子で終わる本物の Git リモートも
      // ここに来るが、その場合の対処（git@ リモートやローカルパスの利用）をエラーメッセージで示している。
      throw new InsecureArchiveUrlError(
        `Archive URLs must use https:// (got ${redactUrlCredentials(repo)}). ` +
          `Re-download the archive from an HTTPS URL — or, if this is a Git ` +
          `repository whose name ends in an archive extension, use its ` +
          `git@/SSH remote, or clone it into a directory whose name does not end ` +
          `in .zip or .tar.gz and install from that local path.`,
      );
    }
    installMetadata = {
      source: repoSource,
      type: 'git',
      pluginName,
    };

    // Try to fetch marketplace config from GitHub
    // GitHub からマーケットプレイス設定の取得を試みる
    try {
      const { owner, repo: repoName } = parseGitHubRepoForReleases(repoSource);
      marketplaceConfig = await fetchGitHubMarketplaceConfig(
        owner,
        repoName,
        options.networkPolicy,
      );
    } catch {
      // Not a valid GitHub URL or failed to fetch, continue without marketplace config
      // 有効な GitHub URL でないか取得に失敗したので、マーケットプレイス設定なしで続行する
    }
  } else if (isNpmPackage(repo)) {
    // Priority 3: npm package (name or @scope/name, optionally @version)
    // 優先度 3: npm パッケージ（name または @scope/name、任意で @version 付き）
    installMetadata = {
      source: repo,
      type: 'npm',
      pluginName,
    };
  } else if (isOwnerRepoFormat(repo)) {
    // Priority 3: owner/repo format - convert to GitHub URL
    // 優先度 3: owner/repo 形式 - GitHub の URL に変換する
    // 【補足】npm 判定の後に評価されるため、npm パッケージとみなされる文字列はこちらに来ない。
    repoSource = convertOwnerRepoToGitHubUrl(repo);
    installMetadata = {
      source: repoSource,
      type: 'git',
      pluginName,
    };

    // Try to fetch marketplace config from GitHub
    // GitHub からマーケットプレイス設定の取得を試みる
    try {
      const [owner, repoName] = repo.split('/');
      marketplaceConfig = await fetchGitHubMarketplaceConfig(
        owner,
        repoName,
        options.networkPolicy,
      );
    } catch {
      // Not a valid GitHub URL or failed to fetch, continue without marketplace config
      // 有効な GitHub URL でないか取得に失敗したので、マーケットプレイス設定なしで続行する
    }
  } else {
    // None of the above formats matched
    // どの形式にも一致しなかった
    throw new Error(`Install source not found: ${redactUrlCredentials(repo)}`);
  }

  // Step 3: If marketplace config exists, update type to marketplace
  // 手順 3: マーケットプレイス設定があれば、種類をマーケットプレイスに更新する
  // 【注意: 実装との差異】実際には type は変更しておらず、marketplaceConfig と originSource='Claude' を
  // 設定するだけ（type は local / git のまま）。
  if (marketplaceConfig) {
    installMetadata.marketplaceConfig = marketplaceConfig;
    installMetadata.originSource = 'Claude';
  }

  if (options.networkPolicy) {
    installMetadata.networkPolicy = options.networkPolicy;
  }

  return installMetadata;
}

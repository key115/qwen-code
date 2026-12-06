/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * WebFetch tool — fetches content from a URL, converts HTML to markdown,
 * and returns readable content directly or summarizes it with a local source file.
 *
 * Uses direct HTTP fetch with redirect handling, LRU content cache,
 * and secondary model processing via the session ModelProviderManager.
 *
 * 日本語
 * WebFetch ツール — URL からコンテンツを取得し、HTML を Markdown に変換して、
 * 読みやすい内容をそのまま返すか、ローカルに保存したソースファイル付きで要約して返す。
 * リダイレクト処理付きの直接 HTTP 取得、LRU コンテンツキャッシュ、そしてセッションの
 * ModelProviderManager 経由の二次モデル（secondary model）による処理を使う。
 */

// 【補足】このファイルの役割: モデルが呼ぶ WebFetch ツール（引数: url と prompt）の実装。
// 全体の流れ:
// 1. URL 検証（長さ・認証情報の有無・ホスト形式）。http は https に格上げ。
// 2. キャッシュ確認 → 無ければ fetch（リダイレクトは同一オリジンのみ自動追従、別ホストはモデルに通知）。
// 3. HTML は turndown で Markdown 化し、web-fetch-source.ts の saveWebFetchSource() でファイル保存。
// 4. 設定 webfetch_model_policy に従い、direct モードなら本文（先頭 5 万文字まで）をそのまま返し、
//    summary モードなら二次モデル（要約用の別の LLM 呼び出し）に prompt に沿って要約させて返す。
//    事前承認ホスト（web-fetch-preapproved.ts）かどうかは、要約プロンプトの引用制限の緩さに影響する。
// ツール登録は tools/definitions/coreTools.ts（CORE_TOOL_SET）経由。結果型 WebFetchResult は tools.ts。


import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolLiveOutput,
  type ToolResult,
  type ToolUseContext,
  type WebFetchResult,
} from './tools.js';
import { saveWebFetchSource } from './web-fetch-source.js';
import { ToolErrorType } from './tool-error.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';
import { getErrorStatus } from '../utils/httpErrors.js';
import { WEB_FETCH_TOOL_NAME, WEB_FETCH_DISPLAY_NAME } from './tool-names.js';
import { runLogger } from '../utils/runLogger.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import {
  isPreapprovedHost,
  type PreapprovedHostChecker,
} from './web-fetch-preapproved.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { GetModelPolicyCallback } from '../core/model-policy.js';
import { readLimitedResponseBody, unmanagedRequest } from '../utils/fetch.js';
import { BRAND_CLI_BIN, BRAND_WEBSITE_URL } from '../config/brand.js';
import { getVersion } from '../utils/version.js';
import { getConfiguredBusinessVersion } from '../config/brand.js';
import { readRetryAfterHeaderMs } from '../utils/retry-after.js';
import {
  isSessionIdInvariantError,
  SessionIdInvariantError,
} from '../utils/sessionIdInvariantError.js';
import {
  getBusinessInfoFromContext,
  getRequestSetIdFromContext,
} from '../utils/sessionIdContext.js';
import { applyBusinessSubTask } from '../qoder/business-info.js';
import { resolveBusinessIdentity } from '../core/agent-lifecycle-state.js';
import { randomUUID } from 'node:crypto';
import { resolveModelSelectionOverride } from '../provider/session-model.js';
import { mergeModelConfig } from '../provider/model/modelConfig.js';
import { getConfigValue } from '../config-service/index.js';
import { parseObjectGateValue } from '../config-service/features/gateParseUtils.js';

// ---------------------------------------------------------------------------
// Constants
// 定数
// 【補足】URL 長上限 2000 文字、レスポンス本文の上限 10MB、1 リクエストのタイムアウト 60 秒、
// 全体（リダイレクト追従含む）のタイムアウト 120 秒、リダイレクト最大 10 回、
// キャッシュは 15 分有効・合計 52MB まで。Markdown は 10 万文字、そのまま返す素材は 5 万文字まで。
// ---------------------------------------------------------------------------

const MAX_URL_LENGTH = 2000;
const MAX_CONTENT_LENGTH = 10_485_760; // 10 MB （10MB）
const FETCH_TIMEOUT_MS = 60_000;
const TOTAL_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 10;
const CACHE_TTL_MS = 900_000; // 15 min （15 分）
const MAX_CACHE_SIZE = 52_428_800; // 52 MB （52MB）
const INVALID_SESSION_CONTEXT_MESSAGE =
  'WebFetch is unavailable because its model session context is invalid. Continue without WebFetch.';
const MAX_MARKDOWN_LENGTH = 100_000;
const MAX_DIRECT_MATERIAL_LENGTH = 50_000;
const WEB_FETCH_MODEL_POLICY = 'webfetch_model_policy';
const WEB_FETCH_TASK_ID = 'agent_summary';
const WEB_FETCH_MAX_OUTPUT_TOKENS = 8192;
// While the secondary model summarizes the fetched page (which can take
// ~15-25s with no intermediate output), emit a progress heartbeat this often so
// the UI keeps showing forward motion instead of appearing frozen/stuck.
// 二次モデルが取得ページを要約している間（途中出力なしで約 15〜25 秒かかることがある）、
// この間隔で進捗のハートビートを出す。UI が固まった／止まったように見えず、
// 進んでいることを示し続けられるようにするため。
const PROGRESS_HEARTBEAT_MS = 1_000;
const MAX_DIAGNOSTIC_CODE_LENGTH = 80;
const TOOL_ERROR_DETAILS_SCHEMA_VERSION = 1;

// 【補足】エラー時に ToolResult.data に入れる診断データ（テレメトリ用）。
// stage＝どの段階で失敗したか（url_validation / fetch_request / content_size など）、
// subtype＝失敗の分類（rate_limited / network_timeout など）、details_json＝詳細の JSON 文字列。
interface WebFetchDiagnosticData extends Record<string, unknown> {
  tool_error_stage: string;
  tool_error_subtype: string;
  tool_error_details_json: string;
  http_status?: number;
  network_error_code?: string;
}

interface WebFetchDiagnosticOptions {
  httpStatus?: number;
  networkErrorCode?: string;
  details?: Record<string, unknown>;
}

// 【補足】診断データを持ち運ぶための独自例外。深い処理で throw し、execute() の catch で
// data を取り出して ToolResult.data に入れる。
class WebFetchDiagnosticError extends Error {
  constructor(
    message: string,
    readonly data: WebFetchDiagnosticData,
  ) {
    super(message);
    this.name = 'WebFetchDiagnosticError';
  }
}

// 【補足】値が undefined のキーを取り除いたコピーを返す（JSON を小さく保つため）。
function compactDiagnosticObject(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const compacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) compacted[key] = item;
  }
  return compacted;
}

function createWebFetchDiagnosticData(
  stage: string,
  subtype: string,
  options: WebFetchDiagnosticOptions = {},
): WebFetchDiagnosticData {
  const details = compactDiagnosticObject({
    schema_version: TOOL_ERROR_DETAILS_SCHEMA_VERSION,
    tool: WEB_FETCH_DISPLAY_NAME,
    stage,
    subtype,
    ...(options.details ?? {}),
  });

  return compactDiagnosticObject({
    tool_error_stage: stage,
    tool_error_subtype: subtype,
    tool_error_details_json: JSON.stringify(details),
    http_status: options.httpStatus,
    network_error_code: options.networkErrorCode,
  }) as WebFetchDiagnosticData;
}

function isWebFetchDiagnosticError(
  error: unknown,
): error is WebFetchDiagnosticError {
  return error instanceof WebFetchDiagnosticError;
}

// 【補足】エラーコードを 80 文字以内の文字列に正規化する（数値は文字列化、それ以外は undefined）。
function sanitizeDiagnosticCode(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value.slice(0, MAX_DIAGNOSTIC_CODE_LENGTH);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

// 【補足】エラーオブジェクトから code / errorCode / error_code を探す。見つからなければ
// cause（Node.js の fetch は実際のネットワークエラーを error.cause に包む）も調べる。
function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as Record<string, unknown>;
  const directCode = sanitizeDiagnosticCode(
    record['code'] ?? record['errorCode'] ?? record['error_code'],
  );
  if (directCode) return directCode;

  const cause = record['cause'];
  if (typeof cause === 'object' && cause !== null) {
    return sanitizeDiagnosticCode(
      (cause as Record<string, unknown>)['code'] ??
        (cause as Record<string, unknown>)['errorCode'] ??
        (cause as Record<string, unknown>)['error_code'],
    );
  }
  return undefined;
}

// 【補足】ここから 3 関数でエラーを分類する。優先順位は
// HTTP ステータス → ネットワークエラーコード（UND_ERR_*＝undici、EAI_*＝DNS 解決失敗など）→ 'exception'。
function classifyHttpStatus(status: number | undefined): string | undefined {
  if (status === undefined) return undefined;
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth_or_permission';
  if (status >= 500) return 'http_5xx';
  if (status >= 400) return 'http_4xx';
  return undefined;
}

function classifyDiagnosticCode(code: string | undefined): string | undefined {
  if (!code) return undefined;
  const normalized = code.toUpperCase();
  if (normalized.includes('TIMEOUT') || normalized.includes('TIMEDOUT')) {
    return 'network_timeout';
  }
  if (
    normalized.startsWith('UND_ERR') ||
    normalized.startsWith('EAI_') ||
    normalized === 'ECONNRESET' ||
    normalized === 'ECONNREFUSED' ||
    normalized === 'ENOTFOUND'
  ) {
    return 'network_error';
  }
  return 'api_error';
}

function classifyErrorSubtype(error: unknown): string {
  return (
    classifyHttpStatus(getErrorStatus(error)) ??
    classifyDiagnosticCode(getErrorCode(error)) ??
    'exception'
  );
}

// 【補足】取得処理中の例外から診断データを作る。既定は stage='fetch_request' だが、
// このファイル内で投げるエラーメッセージ（'Invalid URL' / 'Response too large' 等）を見て
// stage・subtype をより具体的なものに上書きする。
function createFetchProcessingDiagnosticData(
  error: unknown,
): WebFetchDiagnosticData {
  const status = getErrorStatus(error);
  const code = getErrorCode(error);
  const message = getErrorMessage(error).toLowerCase();
  let stage = 'fetch_request';
  let subtype = classifyErrorSubtype(error);

  if (message.includes('invalid url')) {
    stage = 'url_validation';
    subtype = 'invalid_url';
  } else if (message.includes('response too large')) {
    stage = 'content_size';
    subtype = 'response_too_large';
  } else if (message.includes('too many redirects')) {
    subtype = 'too_many_redirects';
  } else if (message.includes('redirect missing location')) {
    subtype = 'redirect_error';
  }

  return createWebFetchDiagnosticData(stage, subtype, {
    httpStatus: status,
    networkErrorCode: code,
    details: compactDiagnosticObject({
      http: status !== undefined ? { status } : undefined,
      network: code ? { error_code: code } : undefined,
    }),
  });
}

// Non-browser identity User-Agent for outbound fetches. Declares who we are
// plus a contact URL (crawler etiquette) instead of impersonating a browser.
// A blank/undici UA or a browser UA can trip UA-based WAFs (e.g. challenge
// pages that return 403 or a 200 interstitial), so we state our identity.
// Version comes from getVersion() (memoized) to match the other product UA
// builders and pick up the same robust package.json fallback.
// 外部への取得で使う、ブラウザを装わない User-Agent。ブラウザのふりをせず、
// 自分が何者かと連絡先 URL を明示する（クローラーの作法）。
// 空／undici 既定の UA やブラウザの UA は、UA ベースの WAF に引っかかることがある
// （例: 403 を返すチャレンジページや、200 で返る中間ページ）。そのため身元を明示する。
// バージョンは getVersion()（メモ化済み）から取り、他の製品 UA 生成処理と揃え、
// 同じ堅牢な package.json フォールバックを利用する。
// 【補足】結果は例えば "qwen/1.2.3 (+https://...)" のような形式になる。
async function getWebFetchUserAgent(): Promise<string> {
  const version = await getVersion();
  return `${BRAND_CLI_BIN}/${version} (+${BRAND_WEBSITE_URL})`;
}

// ---------------------------------------------------------------------------
// URL validation
// URL の検証
// ---------------------------------------------------------------------------

// 【補足】次の場合は不正な URL として拒否する:
// - 2000 文字超 / URL として解析できない
// - user:pass@host のような認証情報を含む（資格情報の漏えい防止）
// - ホスト名にドットが無い（localhost や社内の単一ラベル名などへのアクセス抑止）
function validateURL(url: string): boolean {
  if (url.length > MAX_URL_LENGTH) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.hostname.split('.').length < 2) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Redirect helpers
// リダイレクト関連のヘルパー
// ---------------------------------------------------------------------------

// 【補足】リダイレクト先を自動追従してよいかの判定。プロトコル・ポートが同じで、
// 認証情報を含まず、先頭の "www." を除いたホスト名が一致すれば「同一オリジン」とみなす。
// 例: https://example.com → https://www.example.com は追従可、別ドメインへは追従しない。
function isSameOrigin(a: string, b: string): boolean {
  try {
    const urlA = new URL(a);
    const urlB = new URL(b);
    if (urlB.protocol !== urlA.protocol) return false;
    if (urlB.port !== urlA.port) return false;
    if (urlB.username || urlB.password) return false;
    const strip = (h: string) => h.replace(/^www\./, '');
    return strip(urlA.hostname) === strip(urlB.hostname);
  } catch {
    return false;
  }
}

// 【補足】Location ヘッダーが相対パス（例: "/new"）でも、元 URL を基準に絶対 URL に解決する。
function resolveRedirectUrl(location: string, baseUrl: string): string {
  try {
    return new URL(location, baseUrl).toString();
  } catch {
    return location;
  }
}

// ---------------------------------------------------------------------------
// LRU Content Cache
// LRU（最も長く使われていないものから捨てる）方式のコンテンツキャッシュ
// ---------------------------------------------------------------------------

interface CacheEntry<V> {
  value: V;
  sizeBytes: number;
  expiresAt: number;
}

// 【補足】サイズ上限（バイト）と有効期限（TTL）付きのキャッシュ。
// JavaScript の Map は「挿入順」を保持するため、アクセス時に delete → set で末尾へ移動すれば
// 先頭が最も古いエントリになる（Java の LinkedHashMap(accessOrder=true) と同じ発想）。
// 同じ URL を短時間に何度も取得するときのネットワーク往復を省く。
class ContentCache<V> {
  private readonly map = new Map<string, CacheEntry<V>>();
  private totalBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly ttlMs: number,
  ) {}

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      this.totalBytes -= entry.sizeBytes;
      runLogger.debug(
        `[WebFetch] cache expired for ${key}, evicted ${entry.sizeBytes} bytes`,
      );
      return undefined;
    }
    // Move to end for LRU ordering
    // LRU 順序を保つため末尾へ移動する
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, sizeBytes: number): void {
    const existing = this.map.get(key);
    if (existing) {
      this.map.delete(key);
      this.totalBytes -= existing.sizeBytes;
    }
    // Evict oldest entries until we have space
    // 空きができるまで最も古いエントリから追い出す
    // 【補足】`!` は「null/undefined ではない」とコンパイラに断言する非 null アサーション。
    while (this.totalBytes + sizeBytes > this.maxBytes && this.map.size > 0) {
      const oldest = this.map.keys().next().value!;
      const entry = this.map.get(oldest)!;
      this.map.delete(oldest);
      this.totalBytes -= entry.sizeBytes;
      runLogger.debug(
        `[WebFetch] cache LRU evicted ${oldest}, freed ${entry.sizeBytes} bytes`,
      );
    }
    this.map.set(key, {
      value,
      sizeBytes,
      expiresAt: Date.now() + this.ttlMs,
    });
    this.totalBytes += sizeBytes;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

// ---------------------------------------------------------------------------
// Content types
// コンテンツの型
// ---------------------------------------------------------------------------

// 【補足】外部の取得サービス（WebFetchContentProvider）が返すページ内リンク・メディアの情報。
export interface WebFetchPageLink {
  href: string;
  text?: string;
  title?: string;
}

export interface WebFetchPageMedia {
  src: string;
  data?: string;
  alt?: string;
  desc?: string;
  format?: string;
}

/** Optional product fetcher. Undefined keeps the original local fetch path. （任意の製品側フェッチャー。未指定なら従来のローカル取得経路を使う） */
// 【補足】製品（ホストアプリ）が独自のサーバー側取得サービスを差し込める仕組み。
// WebFetchContentProvider が undefined を返す／未設定の場合は、このファイルの直接 fetch にフォールバックする。
export interface WebFetchRemoteContent {
  fetchedAt?: string;
  content: string;
  contentType: string;
  redirectedUrl?: string;
  links?: { internal?: WebFetchPageLink[]; external?: WebFetchPageLink[] };
  media?: {
    images?: WebFetchPageMedia[];
    audios?: WebFetchPageMedia[];
    videos?: WebFetchPageMedia[];
  };
}
export type WebFetchContentProvider = (
  url: string,
  signal: AbortSignal,
) => Promise<WebFetchRemoteContent | undefined>;

/** Supplement the page text with bounded textual references, never inline media bytes. （ページ本文に、上限付きのテキスト形式の参照情報を補う。メディアのバイト列は決して埋め込まない） */
// 【補足】links / media の各エントリを "links.internal: {...}" のような 1 行 JSON にして列挙する。
// JSON.stringify の replacer で 'data'（base64 などの中身）を除外し、budget（文字数予算）を
// 超える行はスキップする。例: budget=500 なら合計 500 文字以内に収まる行だけ出力。
function remoteReferences(
  content: WebFetchRemoteContent,
  budget = Infinity,
): string {
  const header = '\n\nPage links and media (page data):\n';
  const lines: string[] = [];
  let remaining = budget - header.length;
  for (const [group, collections] of [
    ['links', content.links],
    ['media', content.media],
  ] as const) {
    if (!collections) continue;
    for (const [kind, entries] of Object.entries(collections)) {
      for (const entry of entries ?? []) {
        const line = `${group}.${kind}: ${JSON.stringify(entry, (key, value) => (key === 'data' ? undefined : value))}`;
        if (line.length + 1 > remaining) continue;
        lines.push(line);
        remaining -= line.length + 1;
      }
    }
  }
  return lines.length ? header + lines.join('\n') : '';
}

// 【補足】Pick<T, K> は T から指定プロパティだけを抜き出した型を作るユーティリティ型。
type WebFetchContext = Pick<AgentLoopContext, 'config' | 'promptId'>;

// 【補足】取得・変換後のコンテンツ。content は Markdown（またはテキスト）、
// references はユーザー/ファイル向けの参照情報、modelReferences はモデル向けに予算を絞った参照情報。
interface FetchedContent {
  fetchedAt: string;
  references?: string;
  modelReferences?: string;
  content: string;
  bytes: number;
  code: number;
  codeText: string;
}

// 【補足】モジュールスコープのキャッシュ（プロセス内で 1 つ、全セッション共有のシングルトン）。
const cache = new ContentCache<FetchedContent>(MAX_CACHE_SIZE, CACHE_TTL_MS);

// 【補足】キャッシュを空にする。主にテストやセッションリセットで使う。
export function clearWebFetchCache(): void {
  cache.clear();
}

// ---------------------------------------------------------------------------
// Lazy turndown singleton
// turndown（HTML→Markdown 変換ライブラリ）の遅延初期化シングルトン
// 【補足】動的 import() で初回使用時にだけ読み込み、起動時間を短く保つ。
// `??=` は「左辺が null/undefined のときだけ代入する」演算子なので、Promise は一度だけ作られる。
// ---------------------------------------------------------------------------

type TurndownCtor = typeof import('turndown');
let turndownServicePromise: Promise<InstanceType<TurndownCtor>> | undefined;
function getTurndownService(): Promise<InstanceType<TurndownCtor>> {
  return (turndownServicePromise ??= import('turndown').then((m) => {
    const Turndown = (m as unknown as { default: TurndownCtor }).default;
    return new Turndown();
  }));
}

// ---------------------------------------------------------------------------
// Redirect info type
// リダイレクト情報の型
// 【補足】別オリジンへのリダイレクトは自動追従せず、この情報をモデルに返して
// 「新しい URL で改めて WebFetch するか」をモデル（と権限確認）に委ねる。
// ---------------------------------------------------------------------------

interface RedirectInfo {
  type: 'redirect';
  originalUrl: string;
  redirectUrl: string;
  statusCode: number;
}

// Non-2xx HTTP response. Carried structurally so callers can short-circuit
// before the secondary model — an error body is not worth summarizing, and
// doing so wastes ~60s of model time on 404/500 pages.
// 2xx 以外の HTTP 応答。構造化して返すことで、呼び出し側は二次モデルに渡す前に
// 処理を打ち切れる。エラーページの本文は要約する価値がなく、404/500 ページで
// 要約すると約 60 秒ものモデル時間が無駄になるため。
interface HttpErrorInfo {
  type: 'http_error';
  statusCode: number;
  codeText: string;
  retryAfterMs?: number;
  url: string;
}

function isRedirectInfo(
  result: FetchedContent | RedirectInfo | HttpErrorInfo,
): result is RedirectInfo {
  return 'type' in result && result.type === 'redirect';
}

function isHttpErrorInfo(
  result: FetchedContent | RedirectInfo | HttpErrorInfo,
): result is HttpErrorInfo {
  return 'type' in result && result.type === 'http_error';
}

// ---------------------------------------------------------------------------
// Main fetch function
// メインの取得関数
// ---------------------------------------------------------------------------

// 【補足】ローカル（このプロセスから直接）で URL を取得し、Markdown にして返す。
// 戻り値は 3 種のいずれか: 取得成功（FetchedContent）/ 別オリジンへのリダイレクト（RedirectInfo）/
// 2xx 以外の HTTP 応答（HttpErrorInfo）。URL 不正・リダイレクト過多・サイズ超過などは例外を投げる。
// 呼び出し元は WebFetchToolInvocation.fetchContent()（製品側プロバイダーが無い／失敗した場合）。
async function getURLMarkdownContent(
  url: string,
  signal: AbortSignal,
): Promise<FetchedContent | RedirectInfo | HttpErrorInfo> {
  if (!validateURL(url)) {
    runLogger.warn(`[WebFetch] URL validation failed: ${url}`);
    throw new Error(`Invalid URL: ${url}`);
  }

  // Upgrade http → https
  // http を https に格上げする（盗聴・改ざん対策）
  const urlObj = new URL(url);
  if (urlObj.protocol === 'http:') {
    urlObj.protocol = 'https:';
    runLogger.debug(`[WebFetch] upgraded HTTP → HTTPS: ${url}`);
  }
  const upgradedUrl = urlObj.toString();

  runLogger.debug(`[WebFetch] fetching url=${upgradedUrl}`);

  // Check cache
  // キャッシュを確認する
  // 【補足】ヒット時はスプレッド構文 `{ ...cached }` で浅いコピーを返し、呼び出し側が
  // オブジェクトを書き換えてもキャッシュ本体が汚れないようにしている。
  const cached = cache.get(upgradedUrl);
  if (cached) {
    runLogger.debug(
      `[WebFetch] cache hit for ${upgradedUrl}, bytes=${cached.bytes}`,
    );
    return { ...cached };
  }

  // Fetch with redirect handling
  // リダイレクトを自前で処理しながら取得する
  // 【補足】redirect: 'manual' で fetch の自動追従を無効化し、3xx を自分で判定する。
  // 自動追従させると、許可していない別ホストへ黙って移動してしまうため。
  // ループは「同一オリジンへのリダイレクト → URL を差し替えて continue」、
  // 「別オリジン → RedirectInfo を返す」、「3xx 以外 → break」で終わる。
  let currentUrl = upgradedUrl;
  let redirectCount = 0;
  let response: Response;
  const userAgent = await getWebFetchUserAgent();

  while (true) {
    response = await unmanagedRequest(
      currentUrl,
      {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'text/markdown, text/html, */*',
          'User-Agent': userAgent,
        },
        signal,
      },
      { timeoutMs: FETCH_TIMEOUT_MS },
    );

    // Handle redirects
    // リダイレクトを処理する
    if ([301, 302, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('Redirect missing Location header');
      }
      const redirectUrl = resolveRedirectUrl(location, currentUrl);
      redirectCount++;
      runLogger.debug(
        `[WebFetch] redirect #${redirectCount}: ${response.status} → ${redirectUrl}`,
      );
      if (redirectCount > MAX_REDIRECTS) {
        runLogger.warn(
          `[WebFetch] too many redirects (${redirectCount} > ${MAX_REDIRECTS}) for ${url}`,
        );
        throw new Error(`Too many redirects (exceeded ${MAX_REDIRECTS})`);
      }
      if (isSameOrigin(currentUrl, redirectUrl)) {
        currentUrl = redirectUrl;
        continue;
      }
      // Cross-origin redirect — return info to caller
      // 別オリジンへのリダイレクト — 情報を呼び出し側に返す
      runLogger.debug(
        `[WebFetch] cross-origin redirect detected: ${currentUrl} → ${redirectUrl}`,
      );
      return {
        type: 'redirect',
        originalUrl: currentUrl,
        redirectUrl,
        statusCode: response.status,
      };
    }
    break;
  }

  // Non-2xx short-circuit: an error page is not worth reading, converting,
  // caching, or summarizing with the secondary model. Return a structured
  // error so the caller can report it immediately instead of spending ~60s
  // "analyzing" a 404/500 body.
  // 2xx 以外は早期に打ち切る: エラーページは読む・変換する・キャッシュする・二次モデルで
  // 要約する価値がない。構造化したエラーを返し、404/500 の本文を約 60 秒かけて
  // 「分析」する代わりに、呼び出し側がすぐ報告できるようにする。
  // 【補足】`response!` の `!` は、while(true) ループ後に必ず代入済みであることをコンパイラに伝える。
  if (response!.status < 200 || response!.status >= 300) {
    const retryAfterMs = readRetryAfterHeaderMs(response!.headers);
    runLogger.warn(
      `[WebFetch] non-2xx status=${response!.status} ${response!.statusText} for ${upgradedUrl}, skipping secondary model`,
    );
    // Release the socket promptly — we never read this error body. Swallow
    // any rejection so it can't surface as an unhandled rejection after return.
    // エラー本文は読まないので、ソケットをすぐ解放する。return 後に未処理の
    // Promise 拒否（unhandled rejection）として表面化しないよう、拒否は握りつぶす。
    // 【補足】`void` は「この Promise を await しない」ことを明示する書き方。
    void response!.body?.cancel().catch(() => undefined);
    return {
      type: 'http_error',
      statusCode: response!.status,
      codeText: response!.statusText,
      retryAfterMs,
      url: upgradedUrl,
    };
  }

  // Read body with streaming size limit
  // ストリーミングでサイズ上限を守りながら本文を読む
  // 【補足】10MB を超えた時点で読み込みを中止して例外（'Response too large' 系）にする。
  // 巨大ファイルでメモリを使い果たさないため。
  const buffer = await readLimitedResponseBody(response!, MAX_CONTENT_LENGTH, {
    logTag: 'WebFetch',
  });
  const bodyText = buffer.toString('utf-8');
  const bytes = buffer.byteLength;
  const code = response!.status;
  const codeText = response!.statusText;
  const contentType = response!.headers.get('content-type') ?? '';

  runLogger.debug(
    `[WebFetch] response: status=${code} ${codeText} contentType=${contentType} bytes=${bytes}`,
  );

  // HTML → Markdown conversion
  // HTML を Markdown に変換する（タグが減ってトークン数を大きく節約できる）。HTML 以外はそのまま。
  let content: string;
  if (contentType.includes('text/html')) {
    content = (await getTurndownService()).turndown(bodyText);
    runLogger.debug(
      `[WebFetch] converted HTML→Markdown, length=${content.length}`,
    );
  } else {
    content = bodyText;
  }

  // Store in cache (use content string byte length, not raw HTTP buffer size,
  // since content may be much smaller after HTML→Markdown conversion)
  // キャッシュに保存する（サイズは生の HTTP バッファではなく変換後の文字列のバイト長を使う。
  // HTML→Markdown 変換後はずっと小さくなることがあるため）
  const contentBytes = Buffer.byteLength(content, 'utf-8');
  const fetchedAt = new Date().toISOString();
  cache.set(
    upgradedUrl,
    { bytes, code, codeText, content, fetchedAt },
    contentBytes,
  );
  runLogger.debug(
    `[WebFetch] cached ${upgradedUrl}, rawBytes=${bytes}, storedBytes=${contentBytes}`,
  );

  return { content, bytes, code, codeText, fetchedAt };
}

// ---------------------------------------------------------------------------
// Secondary model prompt
// 二次モデルに渡すプロンプト
// ---------------------------------------------------------------------------

// 【補足】二次モデル（要約用の別の LLM 呼び出し）へのプロンプトを組み立てる。
// 構成: ページ本文 → （切り詰めた場合の注意書き）→ メインモデルが指定した prompt → ガイドライン。
// 事前承認ドメイン（公式ドキュメント等）ではコード例や抜粋を自由に含めてよいが、
// それ以外では著作権配慮のため「引用は 125 文字まで」「歌詞の再現禁止」などの制約を課す。
// bodyTruncated を伝えるのは、本文の一部しか見ていないのに「情報が無い」と誤断させないため。
function makeSecondaryModelPrompt(
  markdownContent: string,
  prompt: string,
  isPreapprovedDomain: boolean,
  bodyTruncated: boolean,
): string {
  const guidelines = isPreapprovedDomain
    ? `Provide a concise response based on the content above. Include relevant details, code examples, and documentation excerpts as needed.`
    : `Provide a concise response based only on the content above. In your response:
 - Enforce a strict 125-character maximum for quotes from any source document. Open Source Software is ok as long as we respect the license.
 - Use quotation marks for exact language from articles; any language outside of the quotation should never be word-for-word the same.
 - You are not a lawyer and never comment on the legality of your own prompts and responses.
 - Never produce or reproduce exact song lyrics.`;

  return `
Web page content:
---
${markdownContent}
---
${bodyTruncated ? '\n[Page body truncated] You are seeing only part of the page body. Do not conclude that information is absent from the full page merely because it is missing from this excerpt.\n' : ''}

${prompt}

${guidelines}
`;
}

// ---------------------------------------------------------------------------
// Parameters
// 引数（パラメーター）
// ---------------------------------------------------------------------------

/**
 * Parameters for the WebFetch tool.
 *
 * 日本語
 * WebFetch ツールの引数。url＝取得対象、prompt＝取得した内容から何を知りたいか（二次モデルへの指示）。
 */
export interface WebFetchToolParams {
  url: string;
  prompt: string;
}

// ---------------------------------------------------------------------------
// Invocation
// 呼び出し（1 回分の実行）
// ---------------------------------------------------------------------------

// 【補足】WebFetch の 1 回分の実行を担うクラス。contentProvider（製品側の取得サービス、任意）と
// preapprovedHostChecker（事前承認ホスト判定。テストで差し替え可能）を注入できる。
class WebFetchToolInvocation extends BaseToolInvocation<
  WebFetchToolParams,
  ToolResult
> {
  constructor(
    private readonly context: WebFetchContext,
    params: WebFetchToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
    private readonly contentProvider?: WebFetchContentProvider,
    private readonly preapprovedHostChecker: PreapprovedHostChecker =
      isPreapprovedHost,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  override getDescription(): string {
    try {
      const hostname = new URL(this.params.url).hostname;
      return `Fetching content from ${hostname}`;
    } catch {
      return `Fetching content from URL`;
    }
  }

  // 【補足】推奨経路。ToolUseContext からセッション ID・モデルポリシー取得関数・モデルキーを
  // 取り出して executeInternal() に渡す。旧来の execute() はこれらを持たない簡易経路。
  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.executeInternal(
      ctx.signal,
      ctx.sessionId ?? this.context.config.getSessionId(),
      ctx.config?.getModelPolicy,
      ctx.updateOutput,
      ctx.modelKey,
    );
  }

  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
  ): Promise<ToolResult> {
    return this.executeInternal(
      signal,
      this.context.config.getSessionId(),
      undefined,
      updateOutput,
    );
  }

  // 【補足】「direct モード（ページ内容をそのまま返す）」か「summary モード（二次モデルで要約）」かを決める。
  // 設定値 webfetch_model_policy は { direct: [モデル名...], summary: [モデル名...] } 形式。
  // - 設定なし・形式不正・読み取り失敗 → direct（安全側の既定）
  // - 現在のモデルが両方に入っている → 矛盾として警告し direct
  // - summary に入っているときだけ summary モード
  // direct の場合、executeOperation() は二次モデルを呼ばず、本文を 5 万文字で切り詰めて返す。
  private useDirectMode(modelKey?: string): boolean {
    try {
      const key = modelKey ?? this.context.config.getModel();
      const raw = getConfigValue(WEB_FETCH_MODEL_POLICY);
      if (raw == null) return true;
      const policy = parseObjectGateValue(raw);
      if (
        !policy ||
        Object.keys(policy).some(
          (name) => name !== 'direct' && name !== 'summary',
        )
      ) return true;
      const direct = policy['direct'];
      const summary = policy['summary'];
      const validList = (value: unknown): value is string[] | undefined =>
        value === undefined ||
        (Array.isArray(value) && value.every((item) => typeof item === 'string'));
      if (!validList(direct) || !validList(summary)) return true;
      if (direct?.includes(key) && summary?.includes(key)) {
        runLogger.warn('[WebFetch] model policy conflict; using direct');
        return true;
      }
      return !summary?.includes(key);
    } catch (error) {
      runLogger.debug(
        `[WebFetch] model policy lookup failed: ${getErrorMessage(error)}`,
      );
      return true;
    }
  }

  private async executeInternal(
    signal: AbortSignal,
    sessionId: string,
    getModelPolicy?: GetModelPolicyCallback,
    updateOutput?: (output: ToolLiveOutput) => void,
    modelKey?: string,
  ): Promise<ToolResult> {
    const startTime = performance.now();
    // Snapshot once per call, including calls that reuse cached content.
    // 呼び出しごとに 1 回だけ判定を確定させる（キャッシュ済みコンテンツを再利用する呼び出しも含む）。
    const direct = this.useDirectMode(modelKey);
    // 【補足】全体タイムアウト（120 秒）の仕組み:
    // 1. deadlineController をタイマーで abort する。
    // 2. AbortSignal.any() でユーザーのキャンセル signal と合成し、取得・要約処理に渡す
    //    （どちらが発火しても下流の fetch / モデル呼び出しが中断される）。
    // 3. deadlineResult は abort 時にタイムアウトのエラー結果で resolve する Promise。
    //    Promise.race で本処理と競わせ、先に終わった方を返す。
    // unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => {
      deadlineController.abort(
        new DOMException(
          `WebFetch timed out after ${TOTAL_TIMEOUT_MS}ms`,
          'TimeoutError',
        ),
      );
    }, TOTAL_TIMEOUT_MS);
    deadlineTimer.unref?.();
    const operationSignal = AbortSignal.any([
      signal,
      deadlineController.signal,
    ]);
    const deadlineResult = new Promise<ToolResult>((resolve) => {
      deadlineController.signal.addEventListener(
        'abort',
        () => {
          const durationMs = Math.round(performance.now() - startTime);
          const message = `WebFetch timed out after ${TOTAL_TIMEOUT_MS}ms.`;
          runLogger.warn(
            `[WebFetch] overall deadline exceeded after ${durationMs}ms`,
          );
          resolve({
            llmContent: `Error: ${message}`,
            returnDisplay: message,
            error: {
              message,
              type: ToolErrorType.WEB_FETCH_PROCESSING_ERROR,
            },
            data: createWebFetchDiagnosticData('overall_deadline', 'timeout', {
              details: {
                timeout_ms: TOTAL_TIMEOUT_MS,
                duration_ms: durationMs,
              },
            }),
          });
        },
        { once: true },
      );
    });

    try {
      const result = await Promise.race([
        this.executeOperation(
          operationSignal,
          sessionId,
          getModelPolicy,
          updateOutput,
          startTime,
          direct,
        ),
        deadlineResult,
      ]);
      return result;
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  // 【補足】取得経路の切り替え:
  // 1. 製品側の contentProvider があれば先にそれで取得する。内容が空・10MB 超なら不正として例外、
  //    別オリジンへのリダイレクトなら RedirectInfo を返す。成功なら Markdown 化して返す
  //    （links/media の参照情報も付ける。モデル向けは 2 万文字に制限）。
  // 2. provider が無い / undefined を返した / 失敗した場合は、ローカル取得 getURLMarkdownContent() へ
  //    フォールバックする（失敗内容はデバッグログのみ）。
  // ただし中断（キャンセル・タイムアウト）された場合は throwIfAborted() で即座に例外にし、フォールバックしない。
  private async fetchContent(
    url: string,
    signal: AbortSignal,
  ): Promise<FetchedContent | RedirectInfo | HttpErrorInfo> {
    signal.throwIfAborted();
    if (!validateURL(url)) throw new Error(`Invalid URL: ${url}`);
    const normalized = new URL(url);
    if (normalized.protocol === 'http:') normalized.protocol = 'https:';
    if (this.contentProvider) {
      try {
        const remote = await this.contentProvider(
          normalized.toString(),
          signal,
        );
        signal.throwIfAborted();
        if (remote) {
          if (
            !remote.content.trim() ||
            Buffer.byteLength(remote.content) > MAX_CONTENT_LENGTH
          ) {
            throw new Error('Invalid remote WebFetch content');
          }
          if (remote.redirectedUrl) {
            const redirected = new URL(remote.redirectedUrl, normalized);
            if (!validateURL(redirected.toString()))
              throw new Error('Invalid remote redirect');
            if (!isSameOrigin(normalized.toString(), redirected.toString())) {
              return {
                type: 'redirect',
                originalUrl: normalized.toString(),
                redirectUrl: redirected.toString(),
                statusCode: 302,
              };
            }
          }
          const pageContent = remote.contentType.includes('html')
            ? (await getTurndownService()).turndown(remote.content)
            : remote.content;
          return {
            content: pageContent,
            references: remoteReferences(remote),
            modelReferences: remoteReferences(remote, 20_000),
            fetchedAt: remote.fetchedAt ?? new Date().toISOString(),
            bytes: Buffer.byteLength(remote.content),
            code: 200,
            codeText: 'OK',
          };
        }
      } catch (error) {
        signal.throwIfAborted();
        runLogger.debug(
          '[WebFetch] remote fetch failed; falling back to local',
          {
            errorType: error instanceof Error ? error.name : typeof error,
            status:
              typeof error === 'object' && error !== null && 'status' in error
                ? error.status
                : undefined,
          },
        );
      }
    }
    signal.throwIfAborted();
    return getURLMarkdownContent(url, signal);
  }

  // 【補足】取得から結果組み立てまでの本処理。executeInternal() が全体タイムアウトと競わせて呼ぶ。
  private async executeOperation(
    signal: AbortSignal,
    sessionId: string,
    getModelPolicy: GetModelPolicyCallback | undefined,
    updateOutput: ((output: ToolLiveOutput) => void) | undefined,
    startTime: number,
    direct: boolean,
  ): Promise<ToolResult> {
    try {
      const { url, prompt } = this.params;
      const parsedUrl = new URL(url);
      const isPreapproved = this.preapprovedHostChecker(
        parsedUrl.hostname,
        parsedUrl.pathname,
      );

      runLogger.debug(
        `[WebFetch] execute: url="${url}" prompt="${prompt.substring(0, 50)}..." preapproved=${isPreapproved}`,
      );

      // Emit an initial progress line so the UI shows forward motion during the
      // network fetch instead of a static "Fetching content from ..." label.
      // 最初の進捗行を出す。ネットワーク取得中も静的な「Fetching content from ...」ラベルではなく、
      // 処理が進んでいる様子を UI に示すため。
      // 【補足】`updateOutput?.(...)` はオプショナルチェーン呼び出し。updateOutput が undefined なら何もしない。
      updateOutput?.(`Fetching content from ${parsedUrl.hostname}…`);

      // Fetch URL content with redirect handling and caching
      // リダイレクト処理とキャッシュ付きで URL の内容を取得する
      const response: FetchedContent | RedirectInfo | HttpErrorInfo =
        await this.fetchContent(url, signal);

      // Handle cross-origin redirect
      // 別オリジンへのリダイレクトを処理する
      // 【補足】エラー扱いにはせず、「新しい URL で WebFetch を呼び直して」という案内文を
      // llmContent として返す。モデルが次のツール呼び出しで追従する（その際に改めて権限確認が走る）。
      if (isRedirectInfo(response)) {
        const statusText =
          response.statusCode === 301
            ? 'Moved Permanently'
            : response.statusCode === 308
              ? 'Permanent Redirect'
              : response.statusCode === 307
                ? 'Temporary Redirect'
                : 'Found';

        const message = `REDIRECT DETECTED: The URL redirects to a different host.

Original URL: ${response.originalUrl}
Redirect URL: ${response.redirectUrl}
Status: ${response.statusCode} ${statusText}

To complete your request, I need to fetch content from the redirected URL. Please use WebFetch again with these parameters:
- url: "${response.redirectUrl}"
- prompt: "${prompt}"`;

        const durationSeconds = (performance.now() - startTime) / 1000;
        runLogger.debug(
          `[WebFetch] cross-origin redirect returned in ${durationSeconds.toFixed(2)}s: ${response.originalUrl} → ${response.redirectUrl}`,
        );

        const toolUseResult: WebFetchResult = {
          bytes: 0,
          code: response.statusCode,
          codeText: statusText,
          result: message,
          durationMs: Math.round(durationSeconds * 1000),
          url: response.originalUrl,
        };
        return {
          llmContent: message,
          returnDisplay: toolUseResult,
          toolUseResult,
        };
      }

      // Non-2xx HTTP response — report immediately, skip the secondary model.
      // 2xx 以外の HTTP 応答 — 二次モデルを使わず即座に報告する。
      // 【補足】error フィールドは付けず、案内文（同じ URL で再試行しないこと、Retry-After があれば
      // その秒数）を llmContent に入れて返す。モデルに別の情報源を探させるため。
      if (isHttpErrorInfo(response)) {
        const retryHint =
          response.retryAfterMs !== undefined
            ? ` The server asked to retry after ${Math.ceil(response.retryAfterMs / 1000)} seconds.`
            : '';
        const message =
          `HTTP ERROR: Fetching ${response.url} returned ${response.statusCode} ${response.codeText}. ` +
          `The page could not be retrieved, so there is no content to analyze. ` +
          `Do not retry this exact URL; verify the URL is correct or try a different source.${retryHint}`;

        const durationSeconds = (performance.now() - startTime) / 1000;
        runLogger.debug(
          `[WebFetch] http error returned in ${durationSeconds.toFixed(2)}s: ${response.statusCode} ${response.codeText} for ${response.url}`,
        );

        const toolUseResult: WebFetchResult = {
          bytes: 0,
          code: response.statusCode,
          codeText: response.codeText,
          result: message,
          durationMs: Math.round(durationSeconds * 1000),
          url: response.url,
        };
        return {
          llmContent: message,
          returnDisplay: toolUseResult,
          toolUseResult,
        };
      }

      // 【補足】ここから取得成功時の処理:
      // 1. 本文＋参照情報（fullContent）を saveWebFetchSource() でローカルファイルに保存する。
      //    失敗しても致命的ではない（警告のみ）。ただし中断・セッション ID 不整合は再 throw。
      // 2. direct モード: 先頭 5 万文字をそのまま返す（超えたら切り詰めの注記を付ける）。
      //    summary モード: 本文を 10 万文字の予算（参照情報の分を差し引く）に収めて二次モデルで要約。
      //    要約に失敗しても、ソースが保存できていれば「保存先を Read/Grep で読んで」と案内して続行する。
      // 3. 最後に保存先ファイルの案内（source.note）を付け、モデルが全文を後から読めるようにする。
      // 【補足】`Awaited<ReturnType<typeof f>>` は「関数 f の戻り値 Promise の中身の型」を取り出す型演算。
      const { content } = response;
      const fullContent = content + (response.references ?? '');
      const directTruncated = fullContent.length > MAX_DIRECT_MATERIAL_LENGTH;
      let source: Awaited<ReturnType<typeof saveWebFetchSource>> | undefined;
      try {
        source = await saveWebFetchSource({
          content: fullContent,
          url,
          fetchedAt: response.fetchedAt,
          projectTempDir: this.context.config.storage.getProjectTempDir(),
          sessionId,
          signal,
        });
      } catch (error) {
        signal.throwIfAborted();
        if (isAbortError(error) || isSessionIdInvariantError(error))
          throw error;
        runLogger.warn('[WebFetch] could not save local source', error);
      }
      signal.throwIfAborted();
      let result: string;
      let summaryDiagnostic: WebFetchDiagnosticData | undefined;
      if (direct) {
        signal.throwIfAborted();
        const preview = fullContent.slice(0, MAX_DIRECT_MATERIAL_LENGTH);
        result =
          preview +
          (directTruncated
            ? `\n\n[WebFetch content truncated: only the first ${MAX_DIRECT_MATERIAL_LENGTH.toLocaleString('en-US')} UTF-16 code units of the readable page materials are included.]`
            : '');
      } else {
        const references = response.modelReferences ?? '';
        const bodyBudget = MAX_MARKDOWN_LENGTH - references.length;
        const bodyTruncated = content.length > bodyBudget;
        const modelContent = content.slice(0, bodyBudget) + references;
        let summary: string;
        try {
          summary = await this.applyPromptToMarkdown(
            prompt,
            modelContent,
            signal,
            sessionId,
            isPreapproved,
            getModelPolicy,
            updateOutput,
            bodyTruncated,
          );
        } catch (error) {
          signal.throwIfAborted();
          if (
            !source ||
            isAbortError(error) ||
            isSessionIdInvariantError(error)
          )
            throw error;
          summary =
            'Summary unavailable. The fetched page source is saved locally; use Read or Grep to inspect it.';
          if (isWebFetchDiagnosticError(error)) summaryDiagnostic = error.data;
          runLogger.warn(
            '[WebFetch] summary failed; returning saved source',
            error,
          );
        }
        signal.throwIfAborted();
        const truncationNotice = bodyTruncated
          ? '\n\nSummary input was truncated: only part of the page body was available for summarization.' +
            (source
              ? ' Use Read or Grep on the complete local file below to check omitted content.'
              : '')
          : '';
        result = summary + truncationNotice;
      }
      result +=
        '\n\n' +
        (source?.note ??
          'Local page source unavailable: the readable content could not be saved; omitted content cannot be read locally.');
      const durationSeconds = (performance.now() - startTime) / 1000;
      runLogger.debug(
        `[WebFetch] returning processed content in ${durationSeconds.toFixed(2)}s`,
      );

      const toolUseResult: WebFetchResult = {
        bytes: response.bytes,
        code: response.code,
        codeText: response.codeText,
        result,
        durationMs: Math.round(durationSeconds * 1000),
        url,
      };
      return {
        llmContent: result,
        returnDisplay: toolUseResult,
        toolUseResult,
        data: summaryDiagnostic,
      };
    } catch (error: unknown) {
      // 【補足】例外を ToolResult に変換する（このメソッドは例外を外に投げない）:
      // - セッション ID 不整合 → 「WebFetch なしで続行して」とモデルに伝えるエラー結果
      // - 中断（キャンセル）→ エラー扱いにしない「キャンセルされた」結果
      // - その他 → 診断データ付きの WEB_FETCH_PROCESSING_ERROR
      if (isSessionIdInvariantError(error)) {
        runLogger.error(
          `[WebFetch] unavailable because the model session context is invalid: ${getErrorMessage(error)}`,
          error,
        );
        return {
          llmContent: INVALID_SESSION_CONTEXT_MESSAGE,
          returnDisplay: 'WebFetch unavailable: invalid session context.',
          error: {
            message: INVALID_SESSION_CONTEXT_MESSAGE,
            type: ToolErrorType.WEB_FETCH_PROCESSING_ERROR,
          },
          data: createWebFetchDiagnosticData(
            'secondary_model_request',
            'invalid_session_context',
            { details: { secondary_model: { used: true } } },
          ),
        };
      }
      if (isAbortError(error)) {
        const durationSeconds = (performance.now() - startTime) / 1000;
        runLogger.debug(
          `[WebFetch] cancelled after ${durationSeconds.toFixed(2)}s: ${this.params.url}`,
        );
        return {
          llmContent: 'Web fetch was cancelled.',
          returnDisplay: 'Fetch cancelled.',
        };
      }
      const errorMessage = `Error during web fetch for "${this.params.url}": ${getErrorMessage(error)}`;
      const data = isWebFetchDiagnosticError(error)
        ? error.data
        : createFetchProcessingDiagnosticData(error);
      runLogger.warn(errorMessage, error);
      return {
        llmContent: `Error: ${errorMessage}`,
        returnDisplay: errorMessage,
        error: {
          message: errorMessage,
          type: ToolErrorType.WEB_FETCH_PROCESSING_ERROR,
        },
        data,
      };
    }
  }

  /**
   * Applies the user prompt to the fetched content using a secondary model.
   *
   * 日本語
   * 二次モデルを使って、取得したコンテンツに（メインモデルが指定した）prompt を適用する。
   * 【補足】処理の流れ:
   * 1. 要約用プロンプトを組み立てる。sessionId が空なら SessionIdInvariantError（不正状態）。
   * 2. getModelPolicy('web_fetch', ...) があれば呼び、使うモデルの上書き指定を得る（pull 型のモデル選択）。
   * 3. ModelProviderManager でモデルを選び、推論（reasoning/thinking）を無効化し出力上限 8192 トークンに設定。
   * 4. 実行中は 1 秒ごとに経過秒数を updateOutput で UI に流す（ハートビート）。
   * 5. manager.inference() で LLM を呼び、text ブロックを連結。max_tokens で止まったら注記を付ける。
   * 6. 失敗時は診断データ付きの WebFetchDiagnosticError に包んで投げる（中断等はそのまま再 throw）。
   */
  private async applyPromptToMarkdown(
    prompt: string,
    markdownContent: string,
    signal: AbortSignal,
    sessionId: string,
    isPreapprovedDomain: boolean,
    getModelPolicy?: GetModelPolicyCallback,
    updateOutput?: (output: ToolLiveOutput) => void,
    bodyTruncated = false,
  ): Promise<string> {
    runLogger.debug(
      `[WebFetch] applyPromptToMarkdown: contentLength=${markdownContent.length} truncated=${bodyTruncated} promptLength=${prompt.length}`,
    );

    const modelPrompt = makeSecondaryModelPrompt(
      markdownContent,
      prompt,
      isPreapprovedDomain,
      bodyTruncated,
    );

    // Pull-mode model selection: call getModelPolicy with purpose 'web_fetch'
    // プル型のモデル選択: 用途 'web_fetch' で getModelPolicy を呼ぶ
    if (sessionId.trim().length === 0) {
      throw new SessionIdInvariantError(
        'Utility model requests require a non-empty sessionId.',
      );
    }
    let requestedModelKey: string | undefined;
    let policyTaskId: string | undefined;
    if (getModelPolicy) {
      const policyResult = await getModelPolicy(
        'web_fetch',
        sessionId,
        0, // turnIndex — not applicable for web fetch （turnIndex。web fetch では該当しない）
        undefined, // agentId （エージェント ID）
        signal,
        undefined, // extras （追加の情報はなし）
      );
      policyTaskId = policyResult?.labels?.taskId;
      if (policyResult?.model) {
        runLogger.debug(
          `[WebFetch] getModelPolicy returned model override: ${policyResult.model}`,
        );
        requestedModelKey = policyResult.model;
      }
    }

    const manager = this.context.config.getModelProviderManager();
    const baseSelection = requestedModelKey !== undefined
      ? await resolveModelSelectionOverride(manager, requestedModelKey)
      : await manager.select({ purpose: 'web_fetch' });
    const resolution = await manager.select({
      purpose: 'web_fetch',
      overrideSelection: {
        model: baseSelection.model,
        config: mergeModelConfig(baseSelection.config, {
          reasoning: { effort: 'none', thinking: { type: 'disabled' } },
          context: { maxOutputTokens: WEB_FETCH_MAX_OUTPUT_TOKENS },
        }),
      },
    });
    const { model } = resolution;
    signal.throwIfAborted();

    runLogger.debug(
      `[WebFetch] invoking secondary model (${model.key}), promptLength=${modelPrompt.length}`,
    );

    // The secondary model summarization can run ~15-25s with no intermediate
    // output. Emit an elapsed-time heartbeat so the tool call visibly advances
    // in the UI instead of looking stuck at "Fetching content from ...".
    // 二次モデルの要約は途中出力なしで約 15〜25 秒かかることがある。経過時間のハートビートを出し、
    // UI 上でツール呼び出しが「Fetching content from ...」で止まって見えず、進んでいると分かるようにする。
    // 【補足】中断（abort）されたらハートビートを止め、finally でもリスナー解除と停止を行う（タイマーのリーク防止）。
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let stopHeartbeat: (() => void) | undefined;
    if (updateOutput) {
      const analyzeStartedAt = Date.now();
      const emitProgress = () => {
        const elapsedSeconds = Math.round(
          (Date.now() - analyzeStartedAt) / 1000,
        );
        updateOutput(
          `Analyzing fetched content with the model… (${elapsedSeconds}s)`,
        );
      };
      emitProgress();
      heartbeat = setInterval(emitProgress, PROGRESS_HEARTBEAT_MS);
      // Don't let the heartbeat keep the process alive on its own.
      // ハートビートだけが理由でプロセスが生き続けないようにする。
      heartbeat.unref?.();
      stopHeartbeat = () => {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
      };
      signal.addEventListener('abort', stopHeartbeat, { once: true });
      if (signal.aborted) stopHeartbeat();
    }

    let result: string;
    const secondaryStartedAt = performance.now();
    try {
      // 【補足】request.qoder はテレメトリ／課金用の付帯情報（セッション ID、タスク ID、業務情報）。
      // 親の業務情報（AsyncLocalStorage 等のコンテキスト由来）があればそれを引き継ぎ、
      // 無ければ新しい ID で 'webfetch_summary' という業務を作る。【推測】製品側の利用量集計に使われる。
      const parentBusiness = getBusinessInfoFromContext();
      const businessVersion =
        parentBusiness?.version ??
        getConfiguredBusinessVersion() ??
        (await getVersion());
      const request = {
        resolution,
        prompt: { messages: [{ role: 'user' as const, content: modelPrompt }] },
        control: { signal },
        qoder: {
          identity: { sessionId, requestSetId: getRequestSetIdFromContext() },
          taskRouting: { taskId: WEB_FETCH_TASK_ID, policyTaskId },
          business: applyBusinessSubTask(
            {
              ...(parentBusiness ?? {
                ...resolveBusinessIdentity(),
                version: businessVersion,
                id: randomUUID(),
                name: 'webfetch_summary',
                begin_at: Date.now(),
                stage: 'init',
              }),
              type: 'webfetch_summary',
            },
            undefined,
            'webfetch_summary',
          ),
        },
      };
      const message = await (await manager.inference(request)).completed;
      result = message.blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      if (message.stopReason === 'max_tokens') {
        const notice =
          '[Response truncated because the model reached its output token limit.]';
        result = result.length > 0 ? `${result}\n\n${notice}` : notice;
      }
    } catch (error: unknown) {
      if (isAbortError(error) || isSessionIdInvariantError(error)) {
        throw error;
      }
      const status = getErrorStatus(error);
      const code = getErrorCode(error);
      runLogger.warn(
        `[WebFetch] secondary model call failed: ${getErrorMessage(error)}`,
      );
      const durationMs = Math.round(performance.now() - secondaryStartedAt);
      throw new WebFetchDiagnosticError(
        getErrorMessage(error),
        createWebFetchDiagnosticData(
          'secondary_model_request',
          classifyErrorSubtype(error),
          {
            httpStatus: status,
            networkErrorCode: code,
            details: {
              secondary_model: compactDiagnosticObject({
                used: true,
                model: model.key,
                provider: model.source,
                status,
                error_code: code,
                duration_ms: durationMs,
              }),
            },
          },
        ),
      );
    } finally {
      if (stopHeartbeat) {
        signal.removeEventListener('abort', stopHeartbeat);
        stopHeartbeat();
      }
    }

    const responseText = result;

    if (!responseText.trim()) {
      runLogger.warn(`[WebFetch] secondary model returned empty response`);
      return 'No response from model';
    }

    runLogger.debug(
      `[WebFetch] secondary model response: length=${responseText.length}`,
    );
    return responseText;
  }
}

// ---------------------------------------------------------------------------
// Tool class
// ツールクラス
// ---------------------------------------------------------------------------

/**
 * A tool to fetch web content and process it using a secondary model.
 *
 * 日本語
 * Web コンテンツを取得し、二次モデルで処理するツール。
 * 【注意: 実装との差異】この JSDoc は直下の ContextWebFetchInvocation ではなく、
 * その下の WebFetchTool クラスの説明と思われる。
 * 【補足】ContextWebFetchInvocation は、ツール生成時に context（設定）を持たない WebFetchTool 用の
 * 「遅延」Invocation。実行時の ToolUseContext に config があれば、それを使って本物の
 * WebFetchToolInvocation を build し直して実行する。config が無ければエラー。
 */
class ContextWebFetchInvocation extends BaseToolInvocation<
  WebFetchToolParams,
  ToolResult
> {
  constructor(
    params: WebFetchToolParams,
    private readonly tool: WebFetchTool,
    name?: string,
    displayName?: string,
  ) {
    super(params, name, displayName);
  }
  getDescription(): string {
    return `Fetching content from ${new URL(this.params.url).hostname}`;
  }
  async execute(): Promise<ToolResult> {
    throw new Error('WebFetch requires a session config');
  }
  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    if (!ctx.config) return this.execute();
    return this.tool.build(this.params, ctx).executeWithContext!(ctx);
  }
}

export class WebFetchTool extends BaseDeclarativeTool<
  WebFetchToolParams,
  ToolResult
> {
  static readonly Name = WEB_FETCH_TOOL_NAME;

  override get maxResultSizeChars(): number {
    // WebFetch bounds its preview and persists the full source itself. Keep the
    // source path and read instructions visible instead of truncating them again.
    // WebFetch は自分でプレビューを上限内に収め、全文も自前で保存する。共通の切り詰めを
    // 再度かけて末尾のソースパスや読み方の案内が消えないよう、切り詰め対象外（Infinity）にする。
    return Infinity;
  }

  constructor(
    private readonly context?: WebFetchContext,
    private readonly contentProvider?: WebFetchContentProvider,
    private readonly preapprovedHostChecker: PreapprovedHostChecker =
      isPreapprovedHost,
  ) {
    super(
      WebFetchTool.Name,
      WEB_FETCH_DISPLAY_NAME,
      CORE_TOOL_SET.WebFetch.description!,
      Kind.Fetch,
      CORE_TOOL_SET.WebFetch.parametersJsonSchema,
      true, // isOutputMarkdown （結果を Markdown として描画）
      true, // canUpdateOutput （実行中の進捗表示に対応）
    );
  }

  // 【補足】実行時コンテキストに config があれば、その config を持つ新しい WebFetchTool を
  // その場で作って build する（セッションごとの設定・ストレージを使うため）。無ければ通常の build。
  override build(
    params: WebFetchToolParams,
    context?: ToolUseContext,
  ): ToolInvocation<WebFetchToolParams, ToolResult> {
    if (context?.config) {
      return new WebFetchTool(
        {
          config: context.config,
          promptId: context.promptId ?? this.context?.promptId ?? '',
        },
        this.contentProvider,
        this.preapprovedHostChecker,
      ).build(params);
    }
    return super.build(params, context);
  }

  /**
   * Validates the parameters for the WebFetch tool.
   *
   * 日本語
   * WebFetch ツールの引数を検証する（url と prompt が空でないこと、プロトコルが http/https であること）。
   */
  protected override validateToolParamValues(
    params: WebFetchToolParams,
  ): string | null {
    if (!params.url || params.url.trim() === '') {
      return "The 'url' parameter is required.";
    }
    if (!params.prompt || params.prompt.trim() === '') {
      return "The 'prompt' parameter is required.";
    }
    try {
      const parsed = new URL(params.url);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        return `Unsupported protocol: "${parsed.protocol}". Only http and https are supported.`;
      }
    } catch {
      return `Invalid URL: "${params.url}"`;
    }
    return null;
  }

  // 【補足】context（設定）を持たないツールインスタンスなら遅延用の ContextWebFetchInvocation を、
  // 持っていれば実処理を行う WebFetchToolInvocation を返す。
  protected createInvocation(
    params: WebFetchToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<WebFetchToolParams, ToolResult> {
    if (!this.context) {
      return new ContextWebFetchInvocation(
        params,
        this,
        _toolName,
        _toolDisplayName,
      );
    }
    return new WebFetchToolInvocation(
      this.context,
      params,
      _toolName,
      _toolDisplayName,
      this.contentProvider,
      this.preapprovedHostChecker,
    );
  }

  // === Permission Pipeline methods ===
  // === 権限パイプライン用のメソッド ===

  // 【補足】自動モードの AI 分類器には "URL: prompt" の形で渡し、どこから何を取得しようとしているかを判定させる。
  override toClassifierInput(input: WebFetchToolParams): unknown {
    return input.prompt ? `${input.url}: ${input.prompt}` : input.url;
  }
}

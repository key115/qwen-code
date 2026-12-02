/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_SESSION_BYTES,
  truncateToolOutput,
  WEB_FETCH_SAVED_TEXT_PREFIX,
  WEB_FETCH_URL_PREFIX,
} from './truncation.js';
import { measureToolOutput, type ToolOutputSize } from './tool-output-size.js';
import { LRUCache } from 'mnemonist';
import { rm } from 'node:fs/promises';
import type { Config } from '../config/config.js';
import {
  fetchWithPolicy,
  type FetchPolicyRedirect,
  type FetchPolicyResponse,
  isConnectionLevelError,
  isPrivateHost,
} from '../utils/fetch.js';
import type { Storage } from '../config/storage.js';
import {
  formatByteSize,
  isBinaryContentType,
  looksLikeText,
  persistBinaryContent,
  sniffFileKind,
} from '../utils/binary-content.js';
import { extractPDFText } from '../utils/pdf.js';
import { runSideQuery } from '../utils/sideQuery.js';
import { ToolErrorType } from './tool-error.js';
import type {
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolResult,
  ToolConfirmationPayload,
  ToolConfirmationOutcome,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { isPreapprovedUrl } from './web-fetch-preapproved.js';
import { createDebugLogger, type DebugLogger } from '../utils/debugLogger.js';
import { parsePositiveIntegerEnv } from '../utils/env.js';
import { getErrorMessage } from '../utils/errors.js';

// 【補足】このファイルの役割: 組み込みツール `web_fetch`（WebFetchTool）の実装。
// - URL を取得（fetchWithPolicy: タイムアウト・サイズ上限・同一ホストのみのリダイレクト追従）し、
//   HTML は turndown で markdown に変換、PDF はテキスト抽出、その他バイナリはディスクに保存する。
// - 取得した本文とユーザーの prompt を「サイドクエリ」（runSideQuery、高速モデルでの別 LLM 呼び出し）
//   に渡して要約・抽出した結果を返す。厳選ドキュメントサイトの markdown は要約せずそのまま返す
//   （packages/core/src/tools/web-fetch-preapproved.ts）。
// - 結果は Storage 単位の LRU キャッシュに 15 分保持する（local モードのみ。managed モードはキャッシュしない）。
// - 権限は常に 'ask'（外部への送信＝情報流出経路になりうるため）。
// - 'local' モードは packages/core/src/config/config.ts のツール登録で、'managed' モード（マネージド
//   セッション向け: https のみ・公開ネットワークのみ・テキストのみ・結果サイズ制限）は
//   packages/cli/src/serve/managed-runtime-tool-executor.ts で生成される。
// - 基底クラス BaseDeclarativeTool / BaseToolInvocation は packages/core/src/tools/tools.ts。

// Full-transfer budget: headers AND body must complete within this window.
// 転送全体の予算: ヘッダーと本文の両方がこの時間内に完了しなければならない。
const FETCH_TIMEOUT_MS = 60_000;
// Backstop for the post-fetch summarization side query. Deliberately above
// the 240s stream idle watchdog so the watchdog's more specific error fires
// first on a hung stream; this only catches pathological slow-drip streams.
// Expiry does NOT fail the tool — executeDirectFetch falls back to returning
// the raw fetched content.
//
// 日本語
// 取得後の要約サイドクエリに対する最終防衛線（backstop）。意図的に 240 秒のストリームアイドル
// 監視（watchdog）より長くしてあり、停止したストリームではウォッチドッグのより具体的なエラーが
// 先に発火する。これが捕まえるのは異常に遅い少しずつ流れるストリームだけである。期限切れでも
// ツールは失敗しない — executeDirectFetch は取得済みの生コンテンツを返す処理にフォールバックする。
const SIDE_QUERY_TIMEOUT_MS = 300_000;
// Deployment/test knob (same convention as QWEN_STREAM_IDLE_TIMEOUT_MS):
// override the processing backstop without code changes. Malformed or
// non-positive values fall back to the default. Values above the max timer
// delay (2^31-1 ms) are rejected rather than clamped — Node truncates larger
// delays to 1ms, which would disable processing instead of extending it.
//
// 日本語
// デプロイ/テスト用の調整つまみ（QWEN_STREAM_IDLE_TIMEOUT_MS と同じ慣例）: コードを変えずに処理の
// 最終防衛線のタイムアウトを上書きできる。不正な値や正でない値はデフォルトに戻る。タイマー遅延の
// 最大値（2^31-1 ms）を超える値は上限に丸めず拒否する — Node はそれより大きい遅延を 1ms に切り詰める
// ため、処理を延長するどころか無効化してしまう。
export function sideQueryTimeoutMs(): number {
  const value = parsePositiveIntegerEnv(
    process.env['QWEN_WEB_FETCH_PROCESSING_TIMEOUT_MS'],
    SIDE_QUERY_TIMEOUT_MS,
  );
  return value > 2_147_483_647 ? SIDE_QUERY_TIMEOUT_MS : value;
}
// Truncation applies to converted/decoded text, never to raw HTML — cutting
// markup before conversion silently destroys content deep in large pages.
// 切り詰めは変換/デコード後のテキストに適用し、生の HTML には決して適用しない — 変換前にマークアップを
// 切ると、大きなページの奥にある内容が黙って失われる。
// 【補足】MANAGED_MAX_CONTENT_BYTES は managed モードの結果上限（16KB）、MAX_RESPONSE_BYTES は
// ダウンロードの上限（10MB）、MAX_REDIRECTS は同一ホスト内リダイレクトの最大追従回数。
const MAX_CONTENT_CHARS = 100_000;
const MANAGED_MAX_CONTENT_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 10;

// 【補足】キャッシュの有効期限（15 分）と最大件数（32 件）。
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_CAPACITY = 32;
// mnemonist's LRUCache has no byte-size accounting; refusing to cache huge
// conversions bounds worst-case memory at CACHE_CAPACITY * this limit.
// Belt-and-braces today: every cached content path pre-truncates to
// ~MAX_CONTENT_CHARS, so this only bites if a future path caches
// untruncated content.
//
// 日本語
// mnemonist の LRUCache はバイトサイズを管理しない。巨大な変換結果をキャッシュしないことで、
// 最悪時のメモリ使用量を CACHE_CAPACITY × この上限に抑える。現状では念のための二重対策
// （belt-and-braces）である: キャッシュされる内容はすべて事前に約 MAX_CONTENT_CHARS に切り詰められて
// いるので、これが効くのは将来、切り詰めずにキャッシュする経路が追加された場合だけである。
const MAX_CACHEABLE_CHARS = 2 * 1024 * 1024;

// 【補足】1 回の取得結果。キャッシュに保存され、executeDirectFetch() がこれを元に結果を組み立てる。
interface CacheEntry {
  fetchedAt: number;
  status: number;
  statusText: string;
  contentType: string;
  byteLength: number;
  finalUrl: string;
  /**
   * Model-facing text, already truncated: converted markdown for HTML,
   * decoded text for textual types, extracted text for PDFs, '' for other
   * binary content.
   *
   * 日本語
   * モデル向けのテキスト（切り詰め済み）: HTML なら変換済み markdown、テキスト系の型ならデコード済み
   * テキスト、PDF なら抽出テキスト、その他のバイナリなら ''。
   */
  content: string;
  // 【補足】切り詰めで溢れた全文テキストの保存先ファイル（read_file でページングして読める）。
  persistedTextPath?: string;
  /**
   * Whether the producer-level truncation below actually reduced `content`.
   * Tracked by content identity, not by the spill path: a failed spill write
   * returns a bounded preview with no `persistedTextPath`.
   *
   * 日本語
   * 下記の生成側（producer）レベルの切り詰めで `content` が実際に短くなったかどうか。保存先パスでは
   * なく内容の同一性で判定する: 保存ファイルの書き込みに失敗した場合も、`persistedTextPath` なしの
   * 上限付きプレビューが返るため。
   */
  reduced?: boolean;
  /** Size of `content` before the producer-level truncation below. （下記の生成側レベルの切り詰め前の `content` のサイズ。） */
  rawOutputSize?: ToolOutputSize | null;
  // 【補足】バイナリを保存したファイルのパスとサイズ。
  persistedPath?: string;
  persistedSize?: number;
  /** Sniffed mime for the persisted-file note (Content-Type may lie). （保存ファイルの注記に使う、中身から推定した MIME 型。Content-Type は偽ることがあるため。） */
  persistedMime?: string;
}

// Caches are keyed by the session's Storage object: one process can host
// several sessions (ACP/SDK) with distinct runtime directories, and a shared
// cache would leak content and persisted-file paths across them. Keying on
// Storage rather than Config also invalidates the cache when a session
// relocates its workspace (/cd replaces config.storage with a new Storage),
// so stale persisted paths under the old project temp dir are never served.
//
// 日本語
// キャッシュはセッションの Storage オブジェクトをキーにする: 1 つのプロセスが複数のセッション
// （ACP/SDK）を、別々のランタイムディレクトリで抱えることがあり、共有キャッシュだとセッション間で
// コンテンツや保存ファイルのパスが漏れてしまう。Config ではなく Storage をキーにすることで、セッションが
// ワークスペースを移動した場合（/cd は config.storage を新しい Storage に置き換える）にもキャッシュが
// 無効化され、古いプロジェクト一時ディレクトリ下の保存パスが返されることはない。
// 【補足】WeakMap はキーが他から参照されなくなると GC で自動的にエントリが消える Map（Java の
// WeakHashMap に相当）。Storage が破棄されればキャッシュも解放される。
let cachesByStorage = new WeakMap<Storage, LRUCache<string, CacheEntry>>();

function getUrlCacheFor(storage: Storage): LRUCache<string, CacheEntry> {
  let cache = cachesByStorage.get(storage);
  if (!cache) {
    cache = new LRUCache<string, CacheEntry>(CACHE_CAPACITY);
    cachesByStorage.set(storage, cache);
  }
  return cache;
}

// 【補足】全キャッシュを破棄する（主にテストのリセット用）。
export function clearWebFetchCache(): void {
  cachesByStorage = new WeakMap();
}

// Lazy singleton: defers the turndown import until the first HTML fetch and
// reuses one instance (construction builds rule objects; .turndown() is
// stateless).
//
// 日本語
// 遅延シングルトン（lazy singleton）: 最初の HTML 取得まで turndown の import を遅らせ、インスタンスを
// 1 つ使い回す（生成時にルールオブジェクトを構築するが、.turndown() 自体は状態を持たない）。
// 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。Promise をキャッシュするので、
// 並行して呼ばれても動的 import（`import('turndown')`）は 1 回しか走らない。
interface HtmlToMarkdownConverter {
  turndown(html: string): string;
}
let turndownPromise: Promise<HtmlToMarkdownConverter> | undefined;
function getTurndownService(): Promise<HtmlToMarkdownConverter> {
  return (turndownPromise ??= import('turndown').then((m) => {
    const service = new m.default();
    // Turndown keeps the text of script/style by default; hydration blobs
    // and inline CSS would eat the truncation budget before real content.
    // Turndown はデフォルトで script/style のテキストを残す。ハイドレーション用のデータ塊や
    // インライン CSS が、本来の内容より先に切り詰め予算を食いつぶしてしまう。
    service.remove(['script', 'style', 'noscript']);
    // The html-to-text predecessor skipped images; turndown would emit
    // ![alt](src) — a single data-URI image can consume the entire
    // truncation budget. Anchors keep their hrefs; only images drop.
    // 前任の html-to-text は画像を飛ばしていたが、turndown は ![alt](src) を出力する — data URI の
    // 画像 1 枚で切り詰め予算全体を消費しうる。リンクは href を保持し、画像だけを落とす。
    service.addRule('drop-images', {
      filter: 'img',
      replacement: () => '',
    });
    return service;
  }));
}

const USER_AGENT_SUFFIX = `(${process.platform}; ${process.arch})`;

/**
 * GitHub blob pages are HTML wrappers; the raw host serves the file itself.
 * This rewrite is applied at invocation-BUILD time (not fetch time) so that
 * permission rules, the confirmation dialog, preapproval, and the network
 * request all see the same destination host — an ask/deny rule for
 * raw.githubusercontent.com must match the request that actually goes there.
 * Matching is on the parsed hostname (github.com, or its www form) and an
 * /owner/repo/blob/... path shape: a lookalike host merely containing
 * "github.com" as a substring, or "github.com"/"/blob/" appearing in the
 * path or query of an unrelated URL, must never trigger the rewrite.
 *
 * 日本語
 * GitHub の blob ページは HTML のラッパーであり、raw ホストがファイルそのものを返す。この書き換えは
 * 取得時ではなく呼び出しの「構築時」に適用される。これにより、権限ルール、確認ダイアログ、事前承認、
 * ネットワークリクエストのすべてが同じ宛先ホストを見ることになる — raw.githubusercontent.com に対する
 * ask/deny ルールは、実際にそこへ向かうリクエストに一致しなければならない。照合は解析済みホスト名
 * （github.com またはその www 形式）と /owner/repo/blob/... というパスの形で行う: 部分文字列として
 * "github.com" を含むだけの紛らわしいホストや、無関係な URL のパス/クエリに "github.com"/"/blob/" が
 * 現れる場合に、書き換えが起きてはならない。
 * 【補足】例: https://github.com/QwenLM/qwen-code/blob/main/README.md
 *   → https://raw.githubusercontent.com/QwenLM/qwen-code/main/README.md
 * WebFetchTool.createInvocation() から呼ばれる。
 */
export function rewriteGitHubBlobUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      return url;
    }
    const rawPath = parsed.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/');
    if (rawPath === parsed.pathname) {
      return url;
    }
    parsed.hostname = 'raw.githubusercontent.com';
    parsed.pathname = rawPath;
    return parsed.toString();
  } catch {
    return url;
  }
}

// 【補足】URL からホスト名を取り出す。解析できなければ入力をそのまま返す（表示・権限ルール用）。
function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

// Hint read_file only for formats it can actually display (mirrors the
// natively-rendered kinds in fileUtils detectFileType: pdf and images); for
// anything else, state the path and let the model pick a tool (shell,
// python, unzip) — a wrong hint sends it down a dead end.
//
// 日本語
// read_file を勧めるのは、それが実際に表示できる形式だけにする（fileUtils の detectFileType で
// ネイティブに描画される種類 — pdf と画像 — に合わせている）。それ以外はパスだけを示し、どのツール
// （shell、python、unzip）を使うかはモデルに任せる — 誤ったヒントは行き止まりに誘導してしまう。
function readHintForPath(persistedPath: string): string {
  if (persistedPath.endsWith('.pdf')) {
    return ` Use ${ToolNames.READ_FILE} to examine it (reads PDFs natively; pass pages for large files).`;
  }
  if (/\.(png|jpe?g|gif|webp)$/.test(persistedPath)) {
    return ` Use ${ToolNames.READ_FILE} to view it.`;
  }
  return '';
}

/**
 * Parameters for the WebFetch tool
 * （WebFetch ツールのパラメータ。モデルが Tool Calling で渡す引数の型）
 */
export interface WebFetchToolParams {
  /**
   * The URL to fetch content from
   * （コンテンツを取得する URL）
   */
  url: string;
  /**
   * The prompt to run on the fetched content
   * （取得したコンテンツに対して実行するプロンプト）
   */
  prompt: string;
  /**
   * Preferred content format (controls only the Accept header)
   * All content is normalized to plain text for LLM processing
   * - auto: Prefers markdown via content negotiation (default)
   * - markdown: Prefer markdown format
   * - html: Prefer HTML format (still converted to text)
   * - text: Prefer plain text format
   *
   * 日本語
   * 優先するコンテンツ形式（Accept ヘッダーだけを制御する）。
   * どの内容も LLM 処理用にプレーンテキストへ正規化される。
   * - auto: コンテンツネゴシエーションで markdown を優先（デフォルト）
   * - markdown: markdown 形式を優先
   * - html: HTML 形式を優先（それでもテキストに変換される）
   * - text: プレーンテキスト形式を優先
   */
  format?: 'auto' | 'markdown' | 'html' | 'text';
}

// 【補足】managed モード用: JSON 文字列化したときのバイト数が MANAGED_MAX_CONTENT_BYTES（16KB）に
// 収まるよう本文を切り詰め、切り詰めの注記を付ける。
// 手順: 1) そのまま収まれば何もしない。2) 収まる最大の文字数 low を二分探索（binary search）で求める
// （JSON エスケープやマルチバイト文字でバイト数が文字数に比例しないため）。3) 末尾が上位サロゲートなら
// 1 文字戻してサロゲートペアの分断を防ぐ。WebFetchToolInvocation.execute() から呼ばれる。
function managedContentPreview(content: string): string {
  if (Buffer.byteLength(JSON.stringify(content)) <= MANAGED_MAX_CONTENT_BYTES)
    return content;
  const notice =
    '\n\n[Content truncated to fit the Managed Session result limit.]';
  let low = 0;
  let high = content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (
      Buffer.byteLength(JSON.stringify(content.slice(0, mid) + notice)) <=
      MANAGED_MAX_CONTENT_BYTES
    )
      low = mid;
    else high = mid - 1;
  }
  if (low > 0 && /[\uD800-\uDBFF]/u.test(content[low - 1])) low--;
  return content.slice(0, low) + notice;
}

/**
 * Implementation of the WebFetch tool invocation logic
 * （WebFetch ツールの 1 回の呼び出し（invocation）の実行ロジック）
 * 【補足】ツール定義（WebFetchTool）が検証済みパラメータから生成する「1 回分の実行単位」。
 * スケジューラー（packages/core/src/core/coreToolScheduler.ts）が権限確認 → execute() の順に扱う。
 * mode は 'local'（通常の CLI）か 'managed'（マネージドセッション）。
 */
class WebFetchToolInvocation extends BaseToolInvocation<
  WebFetchToolParams,
  ToolResult
> {
  private readonly debugLogger: DebugLogger;

  constructor(
    private readonly config: Config,
    params: WebFetchToolParams,
    private readonly mode: 'local' | 'managed',
  ) {
    super(params);
    this.debugLogger = createDebugLogger('WEB_FETCH');
  }

  // 【補足】format パラメータを HTTP の Accept ヘッダー値に変換する。`q=` は優先度（品質値）で、
  // 指定形式を最優先しつつ他の形式も低優先度で受け入れる。
  private getAcceptHeader(): string {
    const format = this.params.format ?? 'auto';
    switch (format) {
      case 'markdown':
        return 'text/markdown, */*;q=0.1';
      case 'html':
        return 'text/html, */*;q=0.1';
      case 'text':
        return 'text/plain, */*;q=0.1';
      case 'auto':
      default:
        return 'text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1';
    }
  }

  private getUserAgent(): string {
    const version = this.config.getCliVersion?.() || 'unknown';
    return `QwenCode/${version} ${USER_AGENT_SUFFIX}`;
  }

  // 【補足】実際に取得する URL の計画（https 昇格した場合は元の http URL も保持）。初回計算後にメモ化する。
  private fetchPlan?: { url: string; upgradedFrom?: string };

  /** The URL actually fetched: blob→raw for GitHub, https upgrade for public hosts. （実際に取得する URL: GitHub は blob→raw、公開ホストは https に昇格。） */
  private getFetchUrl(): string {
    return this.getFetchPlan().url;
  }

  private getFetchPlan(): { url: string; upgradedFrom?: string } {
    return (this.fetchPlan ??= this.computeFetchPlan());
  }

  private computeFetchPlan(): { url: string; upgradedFrom?: string } {
    // params.url is already blob→raw normalized at build time (see
    // rewriteGitHubBlobUrl) — only the scheme concern lives here, since the
    // https upgrade never changes the host that permission rules match on.
    // params.url は構築時に既に blob→raw の正規化済み（rewriteGitHubBlobUrl を参照）— ここで扱うのは
    // スキームの問題だけである。https への昇格は、権限ルールが照合するホストを決して変えないため。
    let url = this.params.url;
    let upgradedFrom: string | undefined;

    // Upgrade http to https for public hosts on the default port only —
    // localhost/private dev servers legitimately speak plain http, and an
    // explicit non-default port (e.g. :8080) usually means a service that
    // does not answer TLS. Parsing normalizes an explicit :80 away, so the
    // upgraded URL targets 443 rather than TLS-on-80.
    // デフォルトポートの公開ホストに限り http を https に昇格する — localhost/プライベートな開発サーバーは
    // 正当に平文 http を話すし、明示的な非デフォルトポート（例: :8080）は通常 TLS に応答しない
    // サービスを意味する。URL の解析で明示的な :80 は正規化により消えるので、昇格後の URL は
    // 80 番ポート上の TLS ではなく 443 番を対象にする。
    if (url.toLowerCase().startsWith('http://') && !isPrivateHost(url)) {
      try {
        const parsed = new URL(url);
        if (parsed.port === '') {
          upgradedFrom = url;
          parsed.protocol = 'https:';
          url = parsed.toString();
          this.debugLogger.debug(`[WebFetchTool] Upgraded to https: ${url}`);
        }
      } catch {
        // keep the original URL
        // 元の URL のままにする
      }
    }

    return { url, upgradedFrom };
  }

  // 【補足】別ホスト（またはスキーム/ポート違い）へのリダイレクトは自動追従しない（権限確認を迂回させない
  // ため）。代わりに、リダイレクト先 URL で web_fetch を呼び直すようモデルに指示する結果を返す。
  private buildRedirectResult(redirect: FetchPolicyRedirect): ToolResult {
    const redirectHost = hostnameOf(redirect.redirectUrl);
    const message =
      this.mode === 'managed'
        ? `Redirect (${redirect.status}) was not followed. Make a new web_fetch call for this destination, subject to the same network policy and approval:\n${redirect.redirectUrl}`
        : `REDIRECT DETECTED: The URL redirects to a different host (or scheme/port), which was not followed automatically.

Original URL: ${redirect.originalUrl}
Redirect URL: ${redirect.redirectUrl}
Status: ${redirect.status}

To fetch the redirected content, call ${WebFetchTool.Name} again with:
- url: "${redirect.redirectUrl}"
- prompt: "${this.params.prompt}"`;
    return {
      llmContent: message,
      returnDisplay: `Redirected to ${redirectHost} (${redirect.status}) — not followed (different host or scheme/port).`,
    };
  }

  // 【補足】結果の先頭に付けるメタデータ行（URL・最終 URL・ステータス・Content-Type・サイズ）を作る。
  private buildMetadataHeader(entry: CacheEntry): string {
    const urlLine =
      entry.finalUrl !== this.params.url
        ? `${WEB_FETCH_URL_PREFIX}${this.params.url} (final: ${entry.finalUrl})`
        : `${WEB_FETCH_URL_PREFIX}${this.params.url}`;
    return `${urlLine}
Status: ${entry.status} ${entry.statusText || 'OK'} | Content-Type: ${entry.contentType || 'unknown'} | Size: ${entry.byteLength.toLocaleString('en-US')} bytes`;
  }

  // 【補足】取得と本文の正規化を行うコア処理。戻り値はキャッシュエントリか、別ホストへのリダイレクト情報。
  // 手順: 1) キャッシュ確認 → 2) fetchWithPolicy で取得（https 昇格に失敗したら元の http で再試行）
  // → 3) リダイレクト/非 2xx の処理 → 4) バイナリ判定 → 5) バイナリは保存（PDF はテキスト抽出）、
  // HTML は markdown 化、その他は UTF-8 デコード → 6) 長すぎれば切り詰めて全文をファイルに退避
  // → 7) キャッシュに保存。
  private async fetchAndProcess(
    signal: AbortSignal,
  ): Promise<CacheEntry | FetchPolicyRedirect> {
    const fetchUrl = this.getFetchUrl();
    const acceptHeader = this.getAcceptHeader();
    const urlCache =
      this.mode === 'managed' ? undefined : getUrlCacheFor(this.config.storage);

    // The format param changes the Accept header, which can change what the
    // server returns — a URL-only key would serve format:'html' content to a
    // later format:'markdown' call. The session ID isolates conversations
    // that share one Config/Storage (/clear and /new call startNewSession
    // with a fresh ID); old-session entries age out of the LRU.
    // format パラメータは Accept ヘッダーを変え、それによってサーバーの返す内容が変わりうる — URL だけを
    // キーにすると、format:'html' の内容を後の format:'markdown' の呼び出しに返してしまう。セッション ID は
    // 同じ Config/Storage を共有する会話同士を分離する（/clear と /new は新しい ID で startNewSession を
    // 呼ぶ）。古いセッションのエントリは LRU から自然に追い出される。
    const cacheKey = `${this.config.getSessionId?.() ?? ''}|${acceptHeader} ${fetchUrl}`;
    const cached = urlCache?.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      this.debugLogger.debug(`[WebFetchTool] Cache hit for ${fetchUrl}`);
      return cached;
    }
    this.debugLogger.debug(
      `[WebFetchTool] Fetching ${fetchUrl} (Accept: ${acceptHeader})`,
    );

    // 【補足】managed モードでは networkPolicy: 'public' でプライベートアドレスへのアクセスを禁止する
    // （SSRF: サーバーサイドリクエストフォージェリ対策）。`as const` はリテラル型 'public' に固定するため。
    const policyOptions = {
      ...(this.mode === 'managed' ? { networkPolicy: 'public' as const } : {}),
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      maxRedirects: MAX_REDIRECTS,
      signal,
      headers: {
        Accept: acceptHeader,
        'User-Agent': this.getUserAgent(),
      },
    };

    const networkStart = Date.now();
    let result;
    let usedHttpFallback = false;
    try {
      result = await fetchWithPolicy(fetchUrl, policyOptions);
    } catch (error) {
      // The https upgrade is opportunistic. When the connection/TLS
      // handshake itself fails (intranet FQDNs resolving to private
      // addresses that only serve plain http), fall back to the URL the
      // caller actually asked for — the user approved the http URL they
      // supplied, and fallback responses are never cached (see below).
      // https への昇格は機会主義的なものである。接続/TLS ハンドシェイク自体が失敗した場合（平文 http
      // しか提供しないプライベートアドレスに解決されるイントラネットの FQDN など）は、呼び出し元が
      // 実際に要求した URL にフォールバックする — ユーザーが承認したのは自分が指定した http URL であり、
      // フォールバックの応答は決してキャッシュしない（下記参照）。
      const { upgradedFrom } = this.getFetchPlan();
      if (
        this.mode !== 'managed' &&
        upgradedFrom &&
        isConnectionLevelError(error)
      ) {
        this.debugLogger.debug(
          `[WebFetchTool] https upgrade failed (${(error as Error).message}); retrying original ${upgradedFrom}`,
        );
        result = await fetchWithPolicy(upgradedFrom, policyOptions);
        usedHttpFallback = true;
      } else {
        throw error;
      }
    }

    const networkMs = Date.now() - networkStart;

    if (result.kind === 'cross-host-redirect') {
      // Never cached; the caller converts it into a redirect ToolResult.
      // キャッシュしない。呼び出し元がリダイレクト用の ToolResult に変換する。
      return result;
    }

    const response: FetchPolicyResponse = result;
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Request failed with status code ${response.status} ${response.statusText}`,
      );
    }

    const extractStart = Date.now();
    const contentType = response.contentType;
    const sniff = sniffFileKind(
      response.body,
      contentType,
      response.contentDisposition,
      response.finalUrl,
    );
    // Servers frequently mislabel binaries (PDF as application/octet-stream
    // or even text/*) — a magic-byte match overrides the Content-Type. When
    // no Content-Type was sent at all, trust a RECOGNIZED filename/URL
    // extension (including a literal .bin) — but never the 'bin' fallback
    // (unknown is not binary), and svg is textual.
    // サーバーはしばしばバイナリに誤ったラベルを付ける（PDF を application/octet-stream や text/* として
    // 返すなど）— マジックバイト（ファイル先頭の識別バイト）が一致すれば Content-Type より優先する。
    // Content-Type がまったく送られていない場合は、「認識できた」ファイル名/URL の拡張子（.bin そのものを
    // 含む）を信頼する — ただし 'bin' のフォールバックは信頼しない（不明 ≠ バイナリ）。また svg はテキスト。
    let isBinary =
      isBinaryContentType(contentType) ||
      sniff.magicMatched ||
      (!contentType &&
        sniff.extensionSource === 'name' &&
        sniff.extension !== 'svg');
    // The reverse mislabel also happens: plain text (.txt/.log/.patch behind
    // misconfigured servers) served as application/octet-stream. With no
    // magic match and no recognized filename extension, a printable body is
    // summarized as text instead of persisted as an opaque .bin the model
    // can do nothing with; NUL bytes or invalid UTF-8 keep it binary.
    // 逆向きの誤ラベルも起きる: 設定の誤ったサーバーの背後にあるプレーンテキスト（.txt/.log/.patch）が
    // application/octet-stream として返される場合である。マジックバイトの一致も認識できる拡張子もなく、
    // 本文が印字可能なら、モデルが扱えない不透明な .bin として保存するのではなくテキストとして要約する。
    // NUL バイトや不正な UTF-8 を含む場合はバイナリのままにする。
    if (
      isBinary &&
      (contentType.split(';')[0] ?? '').trim().toLowerCase() ===
        'application/octet-stream' &&
      !sniff.magicMatched &&
      sniff.extensionSource === 'fallback' &&
      looksLikeText(response.body)
    ) {
      isBinary = false;
    }

    let persistedPath: string | undefined;
    let persistedSize: number | undefined;
    let persistedMime: string | undefined;
    let content: string;

    if (isBinary) {
      if (this.mode === 'managed')
        throw new Error(
          'Managed web_fetch supports text content only; binary downloads are unavailable.',
        );
      // Keep the raw bytes on disk so the model (or shell tools) can inspect
      // them. Binary bytes are never UTF-8 decoded for the side-query —
      // mojibake wastes tokens and misleads the model. PDFs get real text
      // extraction instead.
      // Persisted binaries count against the same session disk budget as
      // other tool-result persistence (reserve before the async write;
      // roll back on failure).
      // 生のバイト列をディスクに残し、モデル（やシェルツール）が調べられるようにする。バイナリのバイト列を
      // サイドクエリ向けに UTF-8 デコードすることはしない — 文字化け（mojibake）はトークンを浪費し、
      // モデルを誤解させる。PDF は代わりに本当のテキスト抽出を行う。
      // 保存したバイナリは、他のツール結果の保存と同じセッションのディスク予算に計上する（非同期の
      // 書き込み前に予約し、失敗したら巻き戻す）。
      const budgetUsed = this.config.getToolResultBytesWritten();
      if (budgetUsed + response.body.length > MAX_SESSION_BYTES) {
        throw new Error(
          `Fetched ${response.body.length} bytes of binary content (${contentType || 'unknown content type'}) but the session's tool-result disk budget is exhausted (${budgetUsed} bytes used of ${MAX_SESSION_BYTES}).`,
        );
      }
      this.config.trackToolResultBytes(response.body.length);

      const persistId = `webfetch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const persisted = await persistBinaryContent(
        response.body,
        sniff.extension,
        this.config.storage.getToolResultsDir(),
        persistId,
      );
      if ('error' in persisted) {
        this.config.trackToolResultBytes(-response.body.length);
        this.debugLogger.error(
          `[WebFetchTool] Failed to persist binary content: ${persisted.error}`,
        );
        // Binary content that can be neither persisted nor decoded is
        // unusable — surfacing a fake success would feed the side-query no
        // data and mislead the model. Fail the tool call instead.
        // 保存もデコードもできないバイナリは使い物にならない — 偽の成功を返すとサイドクエリにデータが
        // 渡らずモデルを誤解させる。代わりにツール呼び出しを失敗させる。
        throw new Error(
          `Fetched ${response.body.length} bytes of binary content (${contentType || 'unknown content type'}) but failed to save it: ${persisted.error}`,
        );
      }
      persistedPath = persisted.filepath;
      persistedSize = persisted.size;
      persistedMime = sniff.mimeType || contentType;

      // 【補足】PDF はテキスト抽出を試みる。抽出中に中断（abort）や例外が起きた場合は、保存済みの
      // PDF ファイルを削除し、ディスク予算の計上も戻してから例外を再送出する。
      content = '';
      if (sniff.extension === 'pdf' && persistedPath) {
        try {
          const pdfText = await extractPDFText(persistedPath, { signal });
          signal.throwIfAborted();
          if (pdfText.success && pdfText.text.trim()) {
            content = pdfText.text;
          } else if (!pdfText.success) {
            this.debugLogger.debug(
              `[WebFetchTool] PDF text extraction failed: ${pdfText.error}`,
            );
          }
        } catch (error) {
          try {
            await rm(persistedPath, { force: true });
            this.config.trackToolResultBytes(-response.body.length);
          } catch (cleanupError) {
            this.debugLogger.error(
              '[WebFetchTool] Failed to remove unused PDF',
              cleanupError,
            );
          }
          throw error;
        }
      }
    } else if (contentType.includes('text/html')) {
      this.debugLogger.debug('[WebFetchTool] Converting HTML to markdown');
      const decoded = response.body.toString('utf-8');
      try {
        const turndown = await getTurndownService();
        content = turndown.turndown(decoded);
      } catch (error) {
        this.debugLogger.error(
          `[WebFetchTool] HTML conversion failed, using raw text`,
          error,
        );
        content = decoded;
      }
    } else {
      content = response.body.toString('utf-8');
    }

    this.debugLogger.debug(
      `[WebFetchTool] network_ms=${networkMs} extract_ms=${Date.now() - extractStart}`,
    );

    // 【補足】local モードで本文が MAX_CONTENT_CHARS を超えたら truncateToolOutput（truncation.ts）で
    // 先頭側を残して切り詰め、全文は一時ファイルに退避する（outputFile）。layer: 'producer' は
    // 「ツール自身による生成時の切り詰め」であることを示す。managed モードは execute() で別途制限する。
    let persistedTextPath: string | undefined;
    let rawOutputSize: ToolOutputSize | undefined;
    let reduced = false;
    if (this.mode !== 'managed' && content.length > MAX_CONTENT_CHARS) {
      rawOutputSize = measureToolOutput(content);
      const shortened = await truncateToolOutput(
        this.config,
        'web_fetch',
        content,
        {
          threshold: MAX_CONTENT_CHARS,
          lines: Number.POSITIVE_INFINITY,
          previewChars: MAX_CONTENT_CHARS - 2000,
          keep: 'head',
          layer: 'producer',
        },
      );
      reduced = content !== shortened.content;
      content = shortened.content;
      persistedTextPath = shortened.outputFile;
    }

    const entry: CacheEntry = {
      persistedTextPath,
      reduced,
      rawOutputSize,
      fetchedAt: Date.now(),
      status: response.status,
      statusText: response.statusText,
      contentType,
      byteLength: response.body.length,
      finalUrl: response.finalUrl,
      content,
      persistedPath,
      persistedSize,
      persistedMime,
    };
    // Never cache a fallback response under the cache key: the key is derived
    // from the upgraded https URL, but the bytes came over plaintext http.
    // Caching them would let a later EXPLICIT https fetch of the same URL hit
    // this entry and receive plaintext content without contacting the TLS
    // endpoint — a silent downgrade of exactly the no-downgrade guarantee the
    // fallback is scoped to preserve.
    // フォールバックの応答は決してキャッシュキーの下に保存しない: キーは昇格後の https URL から作られるが、
    // バイト列は平文の http で届いたものである。キャッシュすると、後で同じ URL を「明示的に」https で
    // 取得したときにこのエントリに当たり、TLS エンドポイントに接続しないまま平文の内容を受け取って
    // しまう — フォールバックが守るべき「ダウングレードしない」保証を黙って破ることになる。
    if (!usedHttpFallback && content.length <= MAX_CACHEABLE_CHARS) {
      urlCache?.set(cacheKey, entry);
    }
    return entry;
  }

  // 【補足】ツール実行の本体。取得結果に応じて次のいずれかを返す:
  // - 別ホストへのリダイレクト → 呼び直しを促す結果
  // - managed モード → メタデータ + 本文をそのまま（要約しない）
  // - 抽出テキストのないバイナリ → メタデータ + 保存先のみ
  // - 厳選ドキュメントサイトの markdown → 本文をそのまま（パススルー）
  // - それ以外 → サイドクエリで prompt に沿って要約した結果（失敗時は生の本文）
  // 例外は（中断以外）エラー付きの ToolResult に変換して返す。
  private async executeDirectFetch(signal: AbortSignal): Promise<ToolResult> {
    const startMs = Date.now();
    const elapsedSuffix = () =>
      ` in ${((Date.now() - startMs) / 1000).toFixed(1)}s`;
    try {
      const entry = await this.fetchAndProcess(signal);
      // CacheEntry has no 'kind' discriminant — this narrows to the redirect.
      // CacheEntry には 'kind' 判別子が無い — これでリダイレクトの型に絞り込まれる。
      // 【補足】`'kind' in entry` は TypeScript の in 演算子による型ガード（type guard）。
      if ('kind' in entry) {
        const redirect = this.buildRedirectResult(entry);
        return {
          ...redirect,
          returnDisplay: `${redirect.returnDisplay}${elapsedSuffix()}`,
        };
      }

      const header =
        this.buildMetadataHeader(entry) +
        (entry.persistedTextPath
          ? `\n${WEB_FETCH_SAVED_TEXT_PREFIX}${entry.persistedTextPath}. Page in with read_file using file_path, offset and limit.`
          : '');
      const binaryNote = entry.persistedPath
        ? `\n\n[Binary content (${entry.persistedMime || entry.contentType || 'unknown'}, ${formatByteSize(entry.persistedSize ?? entry.byteLength)}) saved to ${entry.persistedPath}.${readHintForPath(entry.persistedPath)}]`
        : '';

      const displaySummary = `Received ${formatByteSize(entry.byteLength)} (${entry.status} ${entry.statusText || 'OK'}) from ${hostnameOf(this.params.url)}${entry.persistedPath ? ` — binary saved to ${entry.persistedPath}` : ''}`;

      if (this.mode === 'managed') {
        signal.throwIfAborted();
        return {
          llmContent: `${header}\n\n${entry.content}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()}`,
        };
      }

      // Binary with no extractable text: nothing useful to summarize —
      // return the metadata and file location without a side-query call.
      // 抽出可能なテキストのないバイナリ: 要約に役立つものがない —
      // サイドクエリを呼ばずにメタデータとファイルの場所を返す。
      if (entry.persistedPath && !entry.content) {
        return {
          llmContent: `${header}\n\n[No text could be extracted from this binary content.]${binaryNote}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()}`,
          resultFilePaths: [entry.persistedPath],
        };
      }

      // Trusted markdown passthrough: for a curated docs host serving
      // text/markdown under the size cap, return the content verbatim — zero
      // summarization fidelity loss, no extra model call. This is the list's
      // ONLY remaining job: it is a content-processing optimization decided
      // AFTER the fetch was already permitted and completed, never a
      // permission/network grant. Evaluated against the FINAL URL (post
      // blob→raw rewrite and followed redirects) so a redirect out of a
      // path-scoped entry (github.com/QwenLM → elsewhere) falls back to
      // summarization instead of passing through unrelated content.
      // 信頼された markdown のパススルー: 厳選ドキュメントホストが上限サイズ以下の text/markdown を返した
      // 場合は、内容をそのまま返す — 要約による情報の劣化がなく、追加のモデル呼び出しも不要。これが
      // リストに残された「唯一の」役割である: fetch が既に許可され完了した「後」に決まるコンテンツ処理の
      // 最適化であって、権限やネットワークの許可では決してない。最終 URL（blob→raw 書き換えとリダイレクト
      // 追従の後）で評価するので、パス限定のエントリ（github.com/QwenLM → 他所）からリダイレクトで
      // 外れた場合は、無関係な内容を素通しせずに要約へフォールバックする。
      const preapproved = isPreapprovedUrl(entry.finalUrl);
      if (
        preapproved &&
        entry.contentType.includes('text/markdown') &&
        entry.content.length <= MAX_CONTENT_CHARS &&
        // Length alone is not "nothing was reduced": the producer's stub lands
        // just under the cap, and a reduced page means this content WAS cut —
        // so hand it to the side query that answers the prompt instead. Keyed
        // on the reduction, not the spill path: a failed spill write still
        // returns a bounded preview, with no path to test.
        // 長さだけでは「何も削られていない」ことにならない: 生成側のスタブは上限の少し下に収まり、
        // reduced のページは内容が実際に切られたことを意味する — その場合は prompt に答えるサイドクエリに
        // 渡す。保存パスではなく削減の有無で判定する: 保存ファイルの書き込みに失敗しても上限付き
        // プレビューは返り、判定に使えるパスが無いため。
        !entry.reduced
      ) {
        return {
          llmContent: `${header}\n\n${entry.content}${binaryNote}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()}`,
          rawOutputSize: entry.rawOutputSize,
          ...(entry.persistedPath
            ? { resultFilePaths: [entry.persistedPath] }
            : {}),
        };
      }

      // 【補足】結果に紐づく退避ファイル一覧: 全文の保存先があればそれ、切り詰めたのに保存に失敗した
      // 場合は空配列、切り詰めていなければ undefined（三状態を区別して後段の結果保持処理に渡す）。
      // fallbackPrompt はサイドクエリに渡すユーザーメッセージ（ユーザーの要求 + メタデータ + 本文）。
      const persistedOutputFiles = entry.persistedTextPath
        ? [entry.persistedTextPath]
        : entry.reduced
          ? []
          : undefined;
      const fallbackPrompt = `The user requested the following: "${this.params.prompt}".

I have fetched the content from ${this.params.url}. Fetch metadata:
${header}

Please use the following content to answer the user's request.

---
${entry.content}
---`;

      const sideQueryStart = Date.now();
      let resultText: string;
      try {
        // Runs on the fast model (runSideQuery's default) like claw-code's
        // Haiku summarizer.
        // claw-code の Haiku による要約器と同様に、高速モデル（runSideQuery のデフォルト）で実行する。
        const result = await runSideQuery(this.config, {
          purpose: 'web-fetch',
          // Best-effort: a failure falls back to raw content below; retrying
          // 7× just delays that fallback.
          // ベストエフォート: 失敗したら下で生コンテンツにフォールバックする。7 回も再試行するのは
          // そのフォールバックを遅らせるだけである。
          maxAttempts: 1,
          contents: [{ role: 'user', parts: [{ text: fallbackPrompt }] }],
          systemInstruction:
            'Extract and summarize the requested information from the provided web content. ' +
            'Be concise and accurate. Respond only with the requested information.',
          // Stream so the provider SDK's whole-request timeout only bounds
          // connect + first chunk: an exhaustive extraction can legitimately
          // generate for >120s, and a non-streaming call dies at that SDK
          // deadline and is then re-fired by SDK-internal retries (which
          // maxAttempts does not govern).
          // ストリーミングにすることで、プロバイダー SDK のリクエスト全体のタイムアウトが「接続 + 最初の
          // チャンク」だけを制限するようにする: 網羅的な抽出は正当に 120 秒以上生成し続けることがあり、
          // 非ストリーミング呼び出しだとその SDK の期限で失敗し、さらに SDK 内部の再試行（maxAttempts では
          // 制御できない）で再発射されてしまう。
          stream: true,
          abortSignal: AbortSignal.any([
            signal,
            AbortSignal.timeout(sideQueryTimeoutMs()),
          ]),
        });
        // The stream can deliver its final chunk after the user aborts — a
        // cancelled turn must not surface that late success as a result.
        // ユーザーが中断した後にストリームが最後のチャンクを届けることがある — キャンセルされたターンで、
        // その遅れて届いた成功を結果として表に出してはならない。
        signal.throwIfAborted();
        resultText = (result.text || '').trim();
        this.debugLogger.debug(
          `[WebFetchTool] side_query_ms=${Date.now() - sideQueryStart}`,
        );
      } catch (error) {
        // A cancelled turn must not fabricate a result.
        // キャンセルされたターンで結果をでっち上げてはならない。
        if (signal.aborted) {
          throw error;
        }
        this.debugLogger.error(
          `[WebFetchTool] side_query_ms=${Date.now() - sideQueryStart} (failed); returning raw content`,
          error,
        );
        // The fetch succeeded; only post-fetch processing failed. Return the
        // normalized raw content instead of discarding the transfer (and, for
        // binaries, orphaning the persisted file).
        // 取得自体は成功しており、失敗したのは取得後の処理だけである。転送結果を捨てる（バイナリの場合は
        // 保存ファイルを孤立させる）代わりに、正規化済みの生コンテンツを返す。
        return {
          llmContent: `${header}\n\n[Content processing failed (${getErrorMessage(error)}). The raw fetched content follows.]\n\n${entry.content}${binaryNote}`,
          returnDisplay: `${displaySummary}${elapsedSuffix()} — processing failed, raw content returned`,
          rawOutputSize: entry.rawOutputSize,
          persistedOutputFiles,
          ...(entry.persistedPath
            ? { resultFilePaths: [entry.persistedPath] }
            : {}),
        };
      }
      if (!resultText) {
        resultText =
          '[The processing model returned no content. The fetch itself succeeded — see the metadata above.]';
      }

      return {
        llmContent: `${header}\n\n${resultText}${binaryNote}`,
        returnDisplay: `${displaySummary}${elapsedSuffix()}`,
        rawOutputSize: entry.rawOutputSize,
        persistedOutputFiles,
        ...(entry.persistedPath
          ? { resultFilePaths: [entry.persistedPath] }
          : {}),
      };
    } catch (e) {
      if (signal.aborted) throw e;
      // e may be a non-Error abort reason (throwIfAborted rethrows whatever
      // the aborting caller passed — e.g. a plain string, or null).
      // e は Error 以外の中断理由のこともある（throwIfAborted は中断した呼び出し元が渡したものを
      // そのまま再送出する — 例えば素の文字列や null）。
      const errorMessage = `Error during fetch for ${this.params.url}: ${getErrorMessage(e)}`;
      this.debugLogger.error(`[WebFetchTool] ${errorMessage}`, e);
      return {
        llmContent: `Error: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}${elapsedSuffix()}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.WEB_FETCH_FALLBACK_FAILED,
        },
      };
    }
  }

  // 【補足】確認ダイアログや UI に表示する説明文。prompt が長ければ 100 文字に省略する。
  override getDescription(): string {
    const displayPrompt =
      this.params.prompt.length > 100
        ? this.params.prompt.substring(0, 97) + '...'
        : this.params.prompt;
    const format = this.params.format ?? 'auto';
    return `Fetching content from ${this.params.url} (format: ${format}) and processing with prompt: "${displayPrompt}"`;
  }

  /**
   * WebFetch always requires confirmation: it is an egress operation, not a
   * read. A GET discloses its full path and query to a third party, so a
   * model-produced URL (e.g. under prompt injection) is an exfiltration
   * channel regardless of how "trusted" the host is — there is no curated
   * host list this tool can safely auto-allow on the user's behalf. The
   * permission flow consults this default only when no user rule matches, so
   * a user who wants a no-prompt host can still add their own allow rule.
   * (In AUTO mode, WebFetch is excluded from the safe-tool allowlist and
   * instead judged by the exfiltration-aware classifier.)
   *
   * 日本語
   * WebFetch は常に確認を必要とする: これは読み取りではなく外部への送信（egress）操作である。GET は
   * フルパスとクエリを第三者に開示するので、モデルが生成した URL（例: プロンプトインジェクション下）は、
   * ホストがどれほど「信頼」できても情報流出の経路になる — このツールがユーザーに代わって安全に自動許可
   * できる厳選ホストリストは存在しない。権限フローがこのデフォルトを参照するのは、ユーザーのルールが
   * 一致しない場合だけなので、確認なしにしたいホストがあるユーザーは自分で allow ルールを追加できる。
   * （AUTO モードでは、WebFetch は安全ツールの許可リストから除外され、代わりに情報流出を考慮した
   * 分類器によって判定される。）
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Constructs the web fetch confirmation details.
   * （web fetch の確認ダイアログの詳細を組み立てる。）
   */
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    // Extract the domain for the permission rule.
    // 権限ルール用にドメインを抽出する。
    // 【補足】「常に許可」を選んだ場合に保存されるルールの候補（例: WebFetch(docs.python.org)）。
    const permissionRules = [`WebFetch(${hostnameOf(this.params.url)})`];

    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: `Confirm Web Fetch`,
      prompt: `Fetch content from ${this.params.url} and process with: ${this.params.prompt}`,
      urls: [this.params.url],
      permissionRules,
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
        // 何もしない: 承認の永続化は coreToolScheduler が権限マネージャー（PM）のルール経由で行う
      },
    };
    return confirmationDetails;
  }

  // 【補足】ツール実行のエントリーポイント（スケジューラーから呼ばれる）。managed モードでは
  // llmContent / returnDisplay / エラーメッセージをすべて managedContentPreview() で 16KB 以内に収める。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const result = await this.executeDirectFetch(signal);
    if (this.mode !== 'managed') return result;
    return {
      ...result,
      llmContent:
        typeof result.llmContent === 'string'
          ? managedContentPreview(result.llmContent)
          : result.llmContent,
      returnDisplay:
        typeof result.returnDisplay === 'string'
          ? managedContentPreview(result.returnDisplay)
          : result.returnDisplay,
      ...(result.error
        ? {
            error: {
              ...result.error,
              message: managedContentPreview(result.error.message),
            },
          }
        : {}),
    };
  }
}

/**
 * Implementation of the WebFetch tool logic
 * （WebFetch ツール本体（ツール定義）の実装）
 * 【補足】ツール名・説明文・パラメータの JSON Schema をモデルに公開し、パラメータ検証と
 * 呼び出し（WebFetchToolInvocation）の生成を担う。packages/core/src/config/config.ts でツール
 * レジストリに登録される。説明文の文字列はモデルに送られるプロンプトの一部なので変更しない。
 */
export class WebFetchTool extends BaseDeclarativeTool<
  WebFetchToolParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.WEB_FETCH;

  constructor(
    private readonly config: Config,
    private readonly mode: 'local' | 'managed' = 'local',
  ) {
    super(
      WebFetchTool.Name,
      ToolDisplayNames.WEB_FETCH,
      'Fetches content from a specified URL and processes it using an AI model\n- Takes a URL and a prompt as input\n- Supports content negotiation for markdown (reduces tokens by ~80%)\n- Fetches the URL content and converts HTML to markdown (links preserved)\n- Processes the content with the prompt using an AI model\n- Returns the model\'s response about the content, prefixed with fetch metadata (HTTP status, content type, size)\n- Use this tool when you need to retrieve and analyze web content\n\nUsage notes:\n  - IMPORTANT: This tool cannot access authenticated or private URLs (e.g. Google Docs, Confluence, Jira, private GitHub). If an MCP-provided web fetch tool is available, prefer using that tool instead of this one, as it may have fewer restrictions. All MCP-provided tools start with "mcp__".\n  - The URL must be a fully-formed valid URL\n  - Plain-http URLs to public hosts are upgraded to https automatically; localhost/private hosts are fetched as-is\n  - When a URL redirects to a different host, the redirect is NOT followed; the tool returns the redirect URL so you can re-issue web_fetch with it\n  - Binary content (PDFs, images, archives) is saved to a local file; the result includes the file path — use read_file on it (it reads PDFs and images natively)\n  - Repeated fetches of the same URL within 15 minutes are served from a local cache\n  - The prompt should describe what information you want to extract from the page\n  - format parameter (optional): controls only the Accept header sent to the server. All content is normalized to plain text for LLM processing, regardless of format.\n  - "auto" (default): Prefers markdown via content negotiation, accepts HTML, text, or other content as fallback. Use when user does NOT specify a format.\n  - "markdown": Prefers text/markdown. Use when user explicitly asks for markdown content.\n  - "html": Prefers text/html. Content is still converted to markdown for LLM processing.\n  - "text": Prefers text/plain. Use when user explicitly asks for plain text.\n  - This tool does not modify any files (other than saving fetched binary content)\n  - Results may be summarized if the content is very large\n  - Supports both public and private/localhost URLs using direct fetch',
      Kind.Fetch,
      {
        properties: {
          url: {
            description: 'The URL to fetch content from',
            type: 'string',
          },
          prompt: {
            description: 'The prompt to run on the fetched content',
            type: 'string',
          },
          format: {
            description:
              'Preferred content format (Accept header only): auto (default, prefers markdown), markdown, html, or text. All content is normalized to plain text.',
            type: 'string',
            enum: ['auto', 'markdown', 'html', 'text'],
          },
        },
        required: ['url', 'prompt'],
        type: 'object',
      },
      true, // isOutputMarkdown （出力を markdown として表示する）
      false, // canUpdateOutput （実行中の出力更新はしない）
      true, // shouldDefer — web fetching is infrequent （遅延ロードする — Web 取得の使用頻度は低いため）
      false, // alwaysLoad （常時ロードはしない）
      // 【補足】遅延ロード時にツール検索で使われるキーワード。
      'web fetch url http download content',
    );
  }

  // 【補足】パラメータ検証。エラーメッセージ文字列を返すと呼び出しが拒否され、null なら有効。
  protected override validateToolParamValues(
    params: WebFetchToolParams,
  ): string | null {
    if (!params.url || params.url.trim() === '') {
      return "The 'url' parameter cannot be empty.";
    }
    // Regex rejects non-http(s) schemes and malformed authority that new URL() normalizes away.
    // 正規表現で http(s) 以外のスキームや、new URL() が正規化で消してしまう不正な authority 部を弾く。
    if (!/^https?:\/\//i.test(params.url)) {
      return "The 'url' must be a valid URL starting with http:// or https://.";
    }
    try {
      const parsedUrl = new URL(params.url);
      if (parsedUrl.username || parsedUrl.password) {
        return "The 'url' must not include credentials.";
      }
      if (this.mode === 'managed' && parsedUrl.protocol !== 'https:')
        return 'Managed web_fetch requires an HTTPS URL.';
    } catch {
      return "The 'url' is malformed and could not be parsed.";
    }
    if (!params.prompt || params.prompt.trim() === '') {
      return "The 'prompt' parameter cannot be empty.";
    }
    return null;
  }

  protected createInvocation(
    params: WebFetchToolParams,
  ): ToolInvocation<WebFetchToolParams, ToolResult> {
    // Normalize before the invocation exists: the scheduler feeds
    // invocation.params into evaluatePermissionFlow, so this is what makes
    // domain rules match the host actually contacted.
    // invocation が生成される前に正規化する: スケジューラーは invocation.params を evaluatePermissionFlow に
    // 渡すので、これによってドメインのルールが実際に接続するホストと一致するようになる。
    return new WebFetchToolInvocation(
      this.config,
      {
        ...params,
        url: rewriteGitHubBlobUrl(params.url),
      },
      this.mode,
    );
  }

  override toAutoClassifierInput(
    params: WebFetchToolParams,
  ): Record<string, unknown> {
    // Do not forward the prompt — it may contain sensitive context.
    // prompt は渡さない — 機微なコンテキストを含む可能性があるため。
    // 【補足】AUTO モードの分類器（自動承認判定）に渡す入力。URL だけで判定させる。
    return { url: params.url };
  }
}

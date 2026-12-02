/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが `@https://…` で参照したメディア URL を、ローカルの
// .qwen/omni/downloads/<ランダム>.part へ安全にストリーミングダウンロードする。
// ダウンロードしたバイト列は第三者（DashScope）へアップロードされるため、SSRF（サーバーサイド
// リクエストフォージェリ）対策・DNS リバインディング対策・サイズ上限・タイムアウトを厳格に適用する。
// 主な呼び出し元: packages/cli/src/ui/hooks/atCommandProcessor.ts（parseHttpUrlRef で URL 判定 →
// downloadMediaUrl で取得）。取得後の認識・objects/ への昇格・後片付けは呼び出し側の責務。

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isPrivateHost, isPermittedRedirect } from '../utils/fetch.js';
import {
  resolveNetworkTarget,
  type ResolvedNetworkTarget,
} from '../extension/network-policy.js';
import { loadUndici, detectRuntime } from '../utils/runtimeFetchOptions.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { prepareOmniDownloadsDir } from './storage.js';

const debugLogger = createDebugLogger('omni:download');

/** Thrown for URL localization failures. Messages must stay free of
 * credentials and local filesystem paths; they may include the URL host and
 * HTTP status. */
// URL のローカル化（ダウンロード）失敗時に投げられる。メッセージには認証情報やローカルの
// ファイルシステムパスを含めてはならない。URL のホスト名と HTTP ステータスは含めてよい。
export class OmniDownloadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OmniDownloadError';
  }
}

export interface DownloadedMedia {
  /** Path of the fully-written temp file (inside downloads/). Caller is
   * responsible for recognition, promotion into objects/, and cleanup. This
   * is deliberately the ONLY field: the pipeline re-derives identity (hash,
   * sniff, size) from the file on disk — transfer-time observations such as
   * the server's Content-Type or the final URL must never be trusted, so
   * they are not carried here at all. */
  // 完全に書き終えた一時ファイルのパス（downloads/ 内）。認識、objects/ への昇格、後片付けは
  // 呼び出し側の責務。これが唯一のフィールドなのは意図的: パイプラインは識別情報（ハッシュ、
  // 形式判定、サイズ）をディスク上のファイルから導出し直す — サーバーの Content-Type や最終 URL の
  // ような転送時の観測値は決して信用してはならないので、そもそもここには載せない。
  partPath: string;
}

/** How long the DNS resolve-and-pin step may take before the download is
 * declared stuck. Without it, resolution would be the only phase with no
 * watchdog: a resolver that never answers (and a caller that never aborts)
 * would spin the turn forever. The race abandons rather than cancels the
 * underlying lookup — it only stops waiting for it. */
// DNS の解決＆固定（resolve-and-pin）ステップに許す時間。これを超えるとダウンロードは停止扱いになる。
// これが無いと、解決処理だけが見張り（watchdog）の無いフェーズになってしまう: 応答しないリゾルバー
// （と中断しない呼び出し側）があると、ターンが永遠に回り続ける。競争（race）は下層の名前解決を
// キャンセルするのではなく見捨てるだけ — 待つのをやめるにすぎない。
const RESOLVE_TIMEOUT_MS = 30_000;
// 【補足】HEADER_TIMEOUT_MS: レスポンスヘッダー到着までの上限。IDLE_TIMEOUT_MS: 本文受信中に
// データが途絶えてよい最大時間（チャンクを受け取るたびにリセット）。
const HEADER_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 60_000;
/** Exported so the redirect-budget test can pin the exact fetch count to
 * this constant rather than to a magic number that drifts. */
// リダイレクト回数上限のテストが、ずれていくマジックナンバーではなくこの定数に fetch 回数を
// 固定できるよう export している。
export const MAX_REDIRECTS = 5;

/**
 * Test whether an @-path is a downloadable http(s) URL.
 *
 * Deliberately still matches `http://` even though `downloadMediaUrl` refuses
 * plaintext: recognizing it yields an explicit "must be https" error, whereas
 * failing to recognize it would let the ref fall through to filesystem
 * resolution, where the ENOENT skip drops it with no message at all.
 *
 * 日本語
 * @ パスがダウンロード可能な http(s) URL かどうかを判定する。
 *
 * `downloadMediaUrl` は平文（http）を拒否するが、それでも意図的に `http://` にもマッチさせる:
 * 認識すれば「https でなければならない」という明示的なエラーになるが、認識しなければ参照は
 * ファイルシステムの解決へ流れ、ENOENT によるスキップで何のメッセージもなく捨てられてしまう。
 */
export function parseHttpUrlRef(pathName: string): URL | null {
  if (!/^https?:\/\//i.test(pathName)) return null;
  try {
    return new URL(pathName);
  } catch {
    return null;
  }
}

/**
 * Strip absolute filesystem paths from a message before it enters an
 * OmniDownloadError, keeping only the basename. fs and stream errors embed
 * full local paths (`ENOTDIR: not a directory, mkdir '/home/x/…'`), and
 * OmniDownloadError messages reach the UI and the debug log. The wrap sites
 * below only interpolate fs/undici error text — never URLs — so a
 * separator-based pattern cannot eat anything it should keep.
 *
 * 日本語
 * OmniDownloadError に入れる前に、メッセージから絶対ファイルシステムパスを取り除き、ベース名
 * だけを残す。fs やストリームのエラーには完全なローカルパスが埋め込まれ
 * （`ENOTDIR: not a directory, mkdir '/home/x/…'`）、OmniDownloadError のメッセージは UI と
 * デバッグログに届く。下のラップ箇所は fs/undici のエラーテキストだけを埋め込み、URL は決して
 * 埋め込まないので、区切り文字ベースのパターンが残すべきものを食べてしまうことはない。
 * 【補足】正規表現は「(任意のドライブ文字) + 区切り文字で始まる要素が 2 つ以上」をパスとみなし、
 * その一致部分を path.basename() に置き換える。例: '/home/x/a.part' → 'a.part'。
 */
function scrubPathsFromMessage(message: string): string {
  return message.replace(
    /(?:[A-Za-z]:)?(?:[\\/][^\s'"`\\/]+){2,}[\\/]?/g,
    (match) => path.basename(match),
  );
}

/**
 * Flatten an error's `cause` chain into "CODE: message" fragments. Undici
 * reports connection-level failures as a bare `TypeError: fetch failed` with
 * the actionable reason (ECONNREFUSED, TLS codes) on `cause`; without this
 * the user would see "fetch failed" and nothing they can act on.
 *
 * 日本語
 * エラーの `cause` の連鎖を「CODE: message」形式の断片に平坦化する。undici は接続レベルの失敗を
 * 素の `TypeError: fetch failed` として報告し、対処に役立つ理由（ECONNREFUSED、TLS のコード）は
 * `cause` に入っている。これが無いと、ユーザーには「fetch failed」だけが見え、対処の手がかりが無い。
 * 【補足】最大 4 段まで cause をたどる（無限ループ・過大なメッセージの防止）。
 */
function formatCauseChain(err: unknown): string | undefined {
  const parts: string[] = [];
  let cause: unknown = err instanceof Error ? err.cause : undefined;
  for (let depth = 0; cause != null && depth < 4; depth++) {
    const code = (cause as { code?: unknown }).code;
    const message =
      cause instanceof Error
        ? cause.message
        : typeof cause === 'string'
          ? cause
          : undefined;
    if (typeof code === 'string' && message && !message.includes(code)) {
      parts.push(`${code}: ${message}`);
    } else if (message) {
      parts.push(message);
    } else if (typeof code === 'string') {
      parts.push(code);
    }
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return parts.length > 0 ? scrubPathsFromMessage(parts.join('; ')) : undefined;
}

/**
 * Detect a configured HTTP(S) proxy. Mirrors how the rest of the codebase
 * decides to proxy: config.ts installs a process-wide `EnvHttpProxyAgent` as
 * the global dispatcher when `--proxy`/`settings.proxy` resolves to a value
 * (see Config.initialize), and `EnvHttpProxyAgent` itself honors the
 * `HTTP(S)_PROXY` environment variables — so a proxy is in play if either
 * the env vars are set or that global dispatcher has been installed.
 *
 * 日本語
 * 設定された HTTP(S) プロキシを検出する。コードベースの他の部分がプロキシを使うと判断する方法に
 * 倣っている: config.ts は `--proxy`/`settings.proxy` が値に解決されると、プロセス全体の
 * `EnvHttpProxyAgent` をグローバルディスパッチャーとして設定する（Config.initialize を参照）。そして
 * `EnvHttpProxyAgent` 自体も `HTTP(S)_PROXY` 環境変数を尊重する — したがって環境変数が設定されているか、
 * そのグローバルディスパッチャーが設定済みであれば、プロキシが使われている。
 * 【補足】`Awaited<ReturnType<typeof loadUndici>>` は「loadUndici() の Promise が解決した値の型」を
 * 型レベルで取り出す TS のユーティリティ型の組み合わせ。
 */
function detectConfiguredProxy(
  undici: Awaited<ReturnType<typeof loadUndici>>,
): boolean {
  for (const key of [
    'https_proxy',
    'HTTPS_PROXY',
    'http_proxy',
    'HTTP_PROXY',
    'all_proxy',
    'ALL_PROXY',
  ]) {
    if (process.env[key]) return true;
  }
  try {
    return undici.getGlobalDispatcher() instanceof undici.EnvHttpProxyAgent;
  } catch {
    return false;
  }
}

/**
 * Stream a media URL into `downloads/<id>.part`.
 *
 * Policy (mirrors utils/fetch.ts fetchWithPolicy, but streaming — that
 * helper buffers whole bodies in memory and is unsuitable for GiB media):
 * - https only (plaintext is refused: media swapped in flight would be
 *   uploaded to a third party under the user's account); private/loopback
 *   hosts refused (SSRF), by hostname text
 *   AND by resolved address — and the vetted address is then PINNED to the
 *   connection via an undici agent whose `connect.lookup` returns only that
 *   address, so the client cannot re-resolve the name after validation. A
 *   preflight check alone is check-then-connect: `fetch` resolves again, and a
 *   low-TTL record answering public once then private would still be
 *   connected to. Validation failure (including a name that will not resolve)
 *   fails closed — these bytes are uploaded to a third party, so an
 *   unverifiable host must not be fetched at all;
 * - re-validated and re-pinned at every redirect hop (a permitted same-host
 *   redirect can still re-resolve elsewhere between hops);
 * - Node only: refused outright on runtimes that accept the pinning agent and
 *   ignore it (Bun), since there the pin is unenforceable;
 * - refused outright behind a configured proxy, for the same reason as the
 *   Bun case: through a proxy CONNECT tunnel the proxy resolves the name
 *   itself and the pinned `connect.lookup` never runs, so the pin would be a
 *   claim we cannot keep — while the bare pinned Agent, dispatching directly,
 *   would silently bypass the proxy users are required to route through;
 * - redirects followed only when same-host/protocol/port (isPermittedRedirect),
 *   bounded by MAX_REDIRECTS;
 * - `maxBytes` enforced against BOTH Content-Length and actual bytes written;
 * - three-timer model: resolve watchdog (30s, covering the DNS
 *   resolve-and-pin step), header timeout (30s, cleared when headers arrive),
 *   plus an idle watchdog reset per chunk (60s) — a slow large body is fine,
 *   a stalled one is not;
 * - on ANY failure the `.part` file is removed (no half-download survives).
 *
 * 日本語
 * メディア URL を `downloads/<id>.part` へストリーミングで保存する。
 *
 * ポリシー（utils/fetch.ts の fetchWithPolicy に倣うが、ストリーミング版 — あちらは本文全体を
 * メモリにバッファするので GiB 級のメディアには不向き）:
 * - https のみ（平文は拒否: 転送中にすり替えられたメディアが、ユーザーのアカウントで第三者に
 *   アップロードされてしまうため）。プライベート／ループバックのホストは拒否（SSRF 対策）。
 *   ホスト名の文字列でも、解決後のアドレスでも判定する — さらに検証済みのアドレスを、
 *   `connect.lookup` がそのアドレスだけを返す undici エージェント経由で接続に「固定（PIN）」するので、
 *   検証後にクライアントが名前を再解決することはできない。事前チェックだけでは
 *   「チェックしてから接続」になってしまう: `fetch` が再度解決し、TTL の短いレコードが 1 回目は
 *   公開アドレス、2 回目はプライベートアドレスを返せば、そこに接続されてしまう。検証の失敗
 *   （解決できない名前を含む）は fail closed — これらのバイト列は第三者にアップロードされるので、
 *   検証できないホストからは一切取得してはならない。
 * - リダイレクトのたびに再検証・再固定する（許可された同一ホストへのリダイレクトでも、ホップ間で
 *   別の場所に再解決されうるため）。
 * - Node のみ: 固定用エージェントを受け付けておきながら無視するランタイム（Bun）では、固定を
 *   強制できないので即座に拒否する。
 * - プロキシが設定されている場合も、Bun と同じ理由で即座に拒否する: プロキシの CONNECT トンネル越しでは
 *   プロキシ自身が名前を解決し、固定した `connect.lookup` は実行されないので、固定は守れない約束に
 *   なる — 一方、固定した素の Agent で直接送出すると、ユーザーが経由を義務付けられているプロキシを
 *   黙って迂回してしまう。
 * - リダイレクトは同一ホスト／プロトコル／ポートの場合だけ従い（isPermittedRedirect）、
 *   MAX_REDIRECTS 回までに制限する。
 * - `maxBytes` は Content-Length と実際に書き込んだバイト数の「両方」に対して適用する。
 * - 3 つのタイマーのモデル: 解決の見張り（30 秒、DNS の解決＆固定ステップが対象）、ヘッダーの
 *   タイムアウト（30 秒、ヘッダー到着でクリア）、そしてチャンクごとにリセットされるアイドルの見張り
 *   （60 秒）— 遅い大きな本文は問題ないが、止まったものは駄目。
 * - どんな失敗でも `.part` ファイルは削除される（中途半端なダウンロードは残らない）。
 */
export async function downloadMediaUrl(params: {
  url: string;
  downloadsDir: string;
  maxBytes: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  /**
   * Test seam for the SSRF resolve-and-pin step; production resolves via DNS
   * and pins the answer (see resolveNetworkTarget). Tests inject a fake so
   * they neither touch real DNS nor need a listening socket.
   *
   * 日本語
   * SSRF 対策の解決＆固定ステップ用のテスト差し込み口。本番では DNS で解決してその応答を固定する
   * （resolveNetworkTarget を参照）。テストは偽物を注入するので、実 DNS に触れず待ち受けソケットも不要。
   */
  resolveTarget?: (url: string) => Promise<ResolvedNetworkTarget>;
  /**
   * Test seam for the proxy gate; production detects via the env vars plus
   * the global dispatcher (see detectConfiguredProxy). Tests inject a fake
   * so they neither depend on nor mutate process-wide state.
   *
   * 日本語
   * プロキシのゲート用のテスト差し込み口。本番では環境変数とグローバルディスパッチャーで検出する
   * （detectConfiguredProxy を参照）。テストは偽物を注入するので、プロセス全体の状態に依存も変更もしない。
   */
  detectProxy?: () => boolean;
  /** Test seams for the three watchdogs. Real timers with tiny injected
   * values are more faithful here than fake timers, which fight undici's
   * internals and the stream plumbing. Production always uses the defaults. */
  // 3 つの見張りタイマー用のテスト差し込み口。ここでは小さな値を注入した本物のタイマーの方が、
  // undici の内部やストリームの配管と衝突する偽タイマー（fake timers）よりも忠実。本番では常に既定値を使う。
  resolveTimeoutMs?: number;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
}): Promise<DownloadedMedia> {
  const {
    url,
    downloadsDir,
    maxBytes,
    signal,
    resolveTimeoutMs = RESOLVE_TIMEOUT_MS,
    headerTimeoutMs = HEADER_TIMEOUT_MS,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
  } = params;
  // `'public'` is what turns on resolution + address vetting + pinning; the
  // helper is a no-op passthrough for any other policy.
  // `'public'` を指定することで、解決＋アドレス検証＋固定が有効になる。他のポリシーでは
  // このヘルパーは何もせず素通しする。
  const resolveTarget =
    params.resolveTarget ??
    ((target: string) => resolveNetworkTarget(target, 'public', signal));

  // 【補足】第 1 段階: ホスト名の文字列だけで明らかなプライベートホスト（localhost 等）を拒否する。
  if (isPrivateHost(url)) {
    throw new OmniDownloadError(
      `URL host is not publicly routable (refused for safety): ${new URL(url).hostname}`,
    );
  }

  // isPrivateHost above fails OPEN on unparseable input (returns false), so
  // this re-parse is where a malformed ref first surfaces — unguarded it
  // would escape as a raw TypeError instead of the documented error type.
  // The ref itself stays out of the message (it may embed anything).
  // 上の isPrivateHost は解析できない入力に対して fail OPEN（false を返す）なので、不正な参照が
  // 最初に表に出るのはこの再解析。ガードしないと、文書化されたエラー型ではなく生の TypeError として
  // 漏れてしまう。参照そのものはメッセージに含めない（何が埋め込まれているか分からないため）。
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new OmniDownloadError('URL media ref is not a valid URL (refused).');
  }

  // https only, checked here so the message names the real reason: the
  // resolve-and-pin step below refuses plaintext (its error would just say
  // "could not be verified"). Media fetched over http can be swapped in
  // flight, and these bytes are uploaded to a third party under the user's
  // account — a URL whose contents cannot be attributed to the named host has
  // no business being delivered to the model.
  // https のみ。メッセージが本当の理由を示せるようここでチェックする: 下の解決＆固定ステップも
  // 平文を拒否するが、そのエラーは「could not be verified」としか言わない。http で取得したメディアは
  // 転送中にすり替えられる可能性があり、これらのバイト列はユーザーのアカウントで第三者に
  // アップロードされる — 名前の挙がったホストのものだと確認できない内容を、モデルに渡すべきではない。
  if (parsed.protocol !== 'https:') {
    throw new OmniDownloadError(
      `URL media must be https (refused for safety): ` +
        `${parsed.protocol}//${parsed.hostname}`,
    );
  }

  // Refuse credentials here with download-domain wording; never echo their
  // values in the UI or debug log.
  // 認証情報（user:pass@）入りの URL はダウンロード用の文言でここで拒否する。その値は UI にも
  // デバッグログにも決して出さない。
  if (parsed.username || parsed.password) {
    throw new OmniDownloadError(
      `URL media must not embed credentials (refused for safety): ` +
        `${parsed.hostname}`,
    );
  }

  // Refuse outright on runtimes that cannot bind the connection. Bun accepts
  // `dispatcher` and silently ignores it (its `fetch` is a native
  // implementation, and it shims the `undici` module too, so neither the
  // global nor undici's own `fetch` routes through the agent) — the request
  // would resolve the name itself and connect wherever it landed, with the
  // pinned lookup never called. Since this path uploads the fetched bytes to a
  // third party, an unenforceable pin must be a refusal rather than a claim we
  // cannot keep. The same runtime fact is merely a missed optimization for
  // utils/apiPreconnect.ts, which skips non-Node runtimes for this reason.
  // 接続を固定できないランタイムでは即座に拒否する。Bun は `dispatcher` を受け付けるが黙って無視する
  // （その `fetch` はネイティブ実装で、`undici` モジュールも差し替えているので、グローバルの fetch も
  // undici 自身の `fetch` もエージェントを経由しない）— リクエストは自分で名前を解決し、着いた先に
  // 接続し、固定した lookup は呼ばれない。この経路は取得したバイト列を第三者にアップロードするので、
  // 強制できない固定は守れない約束ではなく拒否でなければならない。同じランタイムの事実は
  // utils/apiPreconnect.ts にとっては最適化を逃すだけであり、そちらはこの理由で Node 以外をスキップしている。
  const runtime = detectRuntime();
  if (runtime !== 'node') {
    throw new OmniDownloadError(
      `URL media requires the Node runtime to verify the connection target ` +
        `(refused for safety on ${runtime}): use a local file path instead of ` +
        `a URL, or run under Node.`,
    );
  }

  const undici = await loadUndici();

  // Refuse outright behind a configured proxy, for the same reason as the
  // Bun case above: the bare pinned Agent below dispatches DIRECTLY, so it
  // would silently bypass the proxy config.ts installs process-wide (and any
  // TLS-inspection policy riding on it) — while routing THROUGH the proxy
  // would hand name resolution to the proxy's CONNECT handling, where the
  // pinned `connect.lookup` never runs and the SSRF pin becomes
  // unenforceable. Either way the promise cannot be kept, so refuse.
  // 上の Bun の場合と同じ理由で、プロキシが設定されていれば即座に拒否する: 下の固定した素の Agent は
  // 直接送出するので、config.ts がプロセス全体に設定したプロキシ（とそれに乗る TLS 検査ポリシー）を
  // 黙って迂回してしまう — 逆にプロキシ経由で送ると、名前解決がプロキシの CONNECT 処理に委ねられ、
  // 固定した `connect.lookup` は実行されず SSRF 対策の固定が強制できなくなる。どちらにしても約束を
  // 守れないので拒否する。
  const proxied = params.detectProxy
    ? params.detectProxy()
    : detectConfiguredProxy(undici);
  if (proxied) {
    throw new OmniDownloadError(
      `URL media fetching is not supported behind a proxy yet (refused): ` +
        `the connection pinning that enforces SSRF protection cannot be ` +
        `applied through a proxy. Download the file manually and use a ` +
        `local path instead.`,
    );
  }

  // Local filesystem failures (ENOTDIR, EROFS, EACCES) must stay inside the
  // OmniDownloadError contract, and fs error text embeds the absolute
  // directory path, which must not reach the UI or the debug log. The
  // prepare step is also the symlink guard: a link planted at downloads/
  // would redirect the streamed bytes to an attacker-chosen location.
  // ローカルのファイルシステムの失敗（ENOTDIR、EROFS、EACCES）も OmniDownloadError の契約内に
  // とどめなければならず、fs のエラーテキストには絶対ディレクトリパスが埋め込まれるが、それを UI や
  // デバッグログに出してはならない。この準備ステップはシンボリックリンクのガードも兼ねる:
  // downloads/ に仕掛けられたリンクがあると、ストリーミングしたバイト列が攻撃者の選んだ場所へ向けられてしまう。
  try {
    await prepareOmniDownloadsDir(downloadsDir);
  } catch (err) {
    throw new OmniDownloadError(
      `Could not prepare the downloads directory for URL media: ${
        err instanceof Error ? scrubPathsFromMessage(err.message) : String(err)
      }`,
      { cause: err },
    );
  }
  const partPath = path.join(
    downloadsDir,
    `${randomBytes(8).toString('hex')}.part`,
  );

  // 【補足】一時ファイル名は 8 バイトの乱数の 16 進表記（推測不能・衝突しにくい）。
  // currentUrl はリダイレクトのたびに更新される「現在の取得先」。
  let currentUrl = url;
  // Kept outside the loop: the pinned agent must stay open for the whole
  // streaming read, and each redirect hop replaces it with one pinned to that
  // hop's freshly vetted address.
  // ループの外に置く: 固定したエージェントはストリーミング読み込みの間ずっと開いていなければならず、
  // リダイレクトのホップごとに、そのホップで新たに検証したアドレスに固定したものへ置き換える。
  // 【補足】`import('undici').Dispatcher` は型の位置でのインポート型（import type 式）。値は読み込まない。
  let dispatcher: import('undici').Dispatcher | undefined;
  try {
    // 【補足】リダイレクト追従ループ。3xx なら continue で次のホップへ、2xx ならストリーミング保存して
    // return する。終了条件は「成功 return」か「例外 throw」のみ。
    for (let redirects = 0; ; redirects++) {
      // Resolve, vet, and PIN before each connect, every hop. The text-level
      // gate above cannot see where a public-looking name actually points,
      // and validating without pinning would only be check-then-connect —
      // `fetch` would resolve the name a second time and could still be
      // handed a private address.
      // 各接続の前、毎ホップで、解決・検証・固定を行う。上の文字列レベルのゲートでは、公開っぽい名前が
      // 実際にどこを指しているかは分からない。また固定せずに検証するだけでは「チェックしてから接続」に
      // すぎない — `fetch` が名前を再度解決し、それでもプライベートアドレスを渡されうる。
      let target: ResolvedNetworkTarget;
      const resolveAbort = new AbortController();
      const resolveTimer = setTimeout(
        () => resolveAbort.abort(new Error('resolve timeout')),
        resolveTimeoutMs,
      );
      try {
        const pending = resolveTarget(currentUrl);
        // The race abandons `pending` on timeout; without this no-op handler
        // a late rejection from the abandoned lookup would surface as an
        // unhandled rejection.
        // タイムアウト時、race は `pending` を見捨てる。この何もしないハンドラーが無いと、
        // 見捨てた名前解決が後から reject したときに未処理の reject（unhandled rejection）として表に出てしまう。
        // 【補足】Promise.race は先に決着した方を採用する。2 つ目の Promise はタイマーの abort で reject する
        // だけの「タイムアウト用 Promise」（`Promise<never>` は決して resolve しない型）。
        pending.catch(() => {});
        target = await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            resolveAbort.signal.addEventListener(
              'abort',
              () => reject(resolveAbort.signal.reason),
              { once: true },
            );
          }),
        ]);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (resolveAbort.signal.aborted) {
          throw new OmniDownloadError(
            `Download timed out resolving ${new URL(currentUrl).hostname} ` +
              `(${resolveTimeoutMs / 1000}s)`,
          );
        }
        // Fail closed: unlike the general web-fetch path, these bytes are
        // uploaded to a third party, so "could not verify" must mean "do not
        // fetch" rather than "connect and hope". The resolver's own text is
        // translated into download-domain phrasing rather than echoed, and
        // nothing server-controlled beyond the hostname may enter the message.
        // fail closed: 一般的な web-fetch 経路と違い、これらのバイト列は第三者にアップロードされるので、
        // 「検証できなかった」は「接続して祈る」ではなく「取得しない」を意味しなければならない。リゾルバー
        // 自身のテキストはそのまま出さず、ダウンロード用の文言に言い換える。ホスト名以外にサーバーが
        // 制御できるものはメッセージに入れてはならない。
        const text = err instanceof Error ? err.message : String(err);
        const reason = /blocked address/i.test(text)
          ? 'resolved to a non-public address'
          : /did not resolve/i.test(text)
            ? 'did not resolve'
            : 'could not be verified';
        throw new OmniDownloadError(
          `URL host ${reason} (refused for safety): ` +
            `${new URL(currentUrl).hostname}`,
          { cause: err },
        );
      } finally {
        clearTimeout(resolveTimer);
      }
      if (!target.lookup) {
        // No pinned lookup means the connection cannot be bound to the vetted
        // address, so DNS-rebinding protection would be a claim we cannot
        // keep. Refuse instead of fetching unpinned.
        // 固定用の lookup が無いということは、接続を検証済みアドレスに縛れないということなので、
        // DNS リバインディング対策は守れない約束になる。固定なしで取得するのではなく拒否する。
        throw new OmniDownloadError(
          `URL host cannot be safely bound to a verified address ` +
            `(refused for safety): ${new URL(currentUrl).hostname}`,
        );
      }
      // Default to undici's OWN fetch, not the global one. The dispatcher below
      // comes from the bundled undici, and Node's built-in fetch may ship a
      // different major version whose handler-interface check rejects it
      // (`invalid onError method`) — see runtimeFetchOptions.ts, which pins
      // undiciFetch for exactly this reason. Here the stakes are higher than a
      // failed request: if the dispatcher were ever dropped rather than
      // rejected, the pin would silently not apply, so fetch and Agent must
      // come from one version.
      // グローバルの fetch ではなく、undici 自身の fetch を既定にする。下のディスパッチャーは同梱の undici
      // から来ており、Node 組み込みの fetch は別のメジャーバージョンを搭載していることがあり、その
      // ハンドラーインターフェースのチェックがそれを拒否する（`invalid onError method`）— まさにこの理由で
      // undiciFetch を固定している runtimeFetchOptions.ts を参照。ここでは失敗するリクエスト以上のものが
      // かかっている: もしディスパッチャーが拒否されずに黙って捨てられたら、固定は黙って適用されなくなる。
      // だから fetch と Agent は同じバージョンから来なければならない。
      const fetchFn = params.fetchFn ?? (undici.fetch as typeof fetch);
      // Replace (not accumulate) the previous hop's agent.
      // 前のホップのエージェントは（溜め込まず）置き換える。
      const previousDispatcher = dispatcher;
      dispatcher = new undici.Agent({ connect: { lookup: target.lookup } });
      await previousDispatcher?.close().catch(() => {});
      const headerAbort = new AbortController();
      const headerTimer = setTimeout(
        () => headerAbort.abort(new Error('header timeout')),
        headerTimeoutMs,
      );
      // 【補足】AbortSignal.any は複数の中断シグナルのどれかが abort されたら abort される合成シグナルを作る。
      // ここでは「呼び出し元の中断」と「ヘッダータイムアウト」を合成している。
      const combined = AbortSignal.any(
        signal ? [signal, headerAbort.signal] : [headerAbort.signal],
      );
      let res: Response;
      try {
        res = await fetchFn(currentUrl, {
          // 【補足】redirect: 'manual' にして自動追従を止め、リダイレクト先を自分で検証する。
          redirect: 'manual',
          signal: combined,
          // Not in the DOM RequestInit type; undici reads it (same cast as
          // services/image-generation-service.ts).
          // DOM の RequestInit 型には無いが、undici はこれを読む（services/image-generation-service.ts と同じキャスト）。
          dispatcher,
        } as RequestInit);
      } catch (err) {
        if (signal?.aborted) throw err;
        // Name the watchdog explicitly: the abort surfaces as a generic
        // AbortError ("This operation was aborted") with the real reason on
        // `cause`, so reading err.message alone would make a timeout
        // indistinguishable from any other failed request.
        // どの見張りかを明示する: abort は汎用の AbortError（「This operation was aborted」）として現れ、
        // 本当の理由は `cause` にあるので、err.message だけを読むとタイムアウトを他の失敗した
        // リクエストと区別できない。
        if (headerAbort.signal.aborted) {
          throw new OmniDownloadError(
            `Download timed out waiting for response headers from ` +
              `${new URL(currentUrl).hostname} (${headerTimeoutMs / 1000}s)`,
          );
        }
        // Undici reports connection-level failures as a bare "fetch failed"
        // TypeError with the actionable reason (ECONNREFUSED, TLS codes) on
        // `cause` — surface that chain, or the user has nothing to act on.
        // undici は接続レベルの失敗を素の「fetch failed」TypeError として報告し、対処に役立つ理由
        // （ECONNREFUSED、TLS のコード）は `cause` にある — その連鎖を表に出さないと、ユーザーは対処しようがない。
        const detail =
          err instanceof Error
            ? scrubPathsFromMessage(err.message)
            : String(err);
        const causeDetail = formatCauseChain(err);
        throw new OmniDownloadError(
          `Download request failed for ${new URL(currentUrl).hostname}: ` +
            `${detail}${causeDetail ? ` (${causeDetail})` : ''}`,
          { cause: err },
        );
      } finally {
        clearTimeout(headerTimer);
      }

      // 【補足】3xx: 本文を捨て、Location を検証して次のホップへ。回数超過・Location 欠落・
      // 別オリジンへのリダイレクトはエラー。
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        if (!location || redirects >= MAX_REDIRECTS) {
          throw new OmniDownloadError(
            `Too many or invalid redirects downloading from ${new URL(currentUrl).hostname}`,
          );
        }
        let redirectUrl: string;
        try {
          redirectUrl = new URL(location, currentUrl).toString();
        } catch {
          // A malformed Location must surface as a download error, not a
          // raw TypeError; the header value itself stays out of the message
          // (server-controlled, and OmniDownloadError reaches the UI).
          // 不正な Location は生の TypeError ではなくダウンロードエラーとして表に出さなければならない。
          // ヘッダーの値そのものはメッセージに含めない（サーバーが制御でき、OmniDownloadError は UI に届くため）。
          throw new OmniDownloadError(
            `Redirect with a malformed Location header from ${new URL(currentUrl).hostname}`,
          );
        }
        if (!isPermittedRedirect(currentUrl, redirectUrl)) {
          throw new OmniDownloadError(
            `Cross-origin redirect refused: ${new URL(currentUrl).hostname} → ${new URL(redirectUrl).hostname}`,
          );
        }
        currentUrl = redirectUrl;
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new OmniDownloadError(
          `Download failed: HTTP ${res.status} from ${new URL(currentUrl).hostname}`,
        );
      }

      // 【補足】Content-Length による事前チェック（ヘッダーが無ければ NaN になりスキップ）。
      // 実際の受信バイト数も下の counter で別途チェックする（ヘッダーは偽れるため）。
      const contentLength = Number(res.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new OmniDownloadError(
          `Download exceeds the omni media limit: Content-Length ${contentLength} > ${maxBytes} bytes.`,
        );
      }
      if (!res.body) {
        throw new OmniDownloadError('Download response had no body.');
      }

      // Stream to disk with byte cap + idle watchdog. Deliberately no hashing
      // here: the pipeline re-derives identity from the file on disk (see
      // DownloadedMedia), so a transfer-time hash would be dead work over up
      // to a GiB of media.
      // バイト上限とアイドルの見張り付きでディスクへストリーミングする。意図的にここではハッシュを
      // 計算しない: パイプラインはディスク上のファイルから識別情報を導出し直す（DownloadedMedia を参照）
      // ので、転送時のハッシュは最大 1 GiB のメディアに対する無駄な作業になる。
      let written = 0;
      const idleAbort = new AbortController();
      let idleTimer = setTimeout(
        () => idleAbort.abort(new Error('idle timeout')),
        idleTimeoutMs,
      );
      const streamSignal = AbortSignal.any(
        signal ? [signal, idleAbort.signal] : [idleAbort.signal],
      );
      try {
        const source = Readable.fromWeb(
          res.body as import('node:stream/web').ReadableStream,
          { signal: streamSignal },
        );
        // 【補足】async ジェネレーター関数（`async function*`）。チャンクを 1 つずつ受け取り、
        // アイドルタイマーをリセットし、累計バイト数が上限を超えたら throw、そうでなければ yield で
        // 次段（書き込みストリーム）へ流す変換ステージとして pipeline に組み込まれる。
        const counter = async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(
              () => idleAbort.abort(new Error('idle timeout')),
              idleTimeoutMs,
            );
            written += chunk.length;
            if (written > maxBytes) {
              throw new OmniDownloadError(
                `Download exceeds the omni media limit: >${maxBytes} bytes received.`,
              );
            }
            yield chunk;
          }
        };
        // The fd must be open BEFORE the pipeline runs: createWriteStream
        // opens lazily, so a failure on an all-synchronous body (e.g. the
        // byte cap tripping on the first chunks) could otherwise reject —
        // and reach the outer `.part` cleanup — before the file was even
        // created, resurrecting the `.part` after its rm. (On open failure
        // the stream self-destructs and `once` rejects into the catch.)
        // pipeline を実行する「前に」fd を開いておかなければならない: createWriteStream は遅延して開くので、
        // すべて同期的な本文で失敗した場合（例: 最初のチャンクでバイト上限に達する）、ファイルが作られる
        // 前に reject して外側の `.part` 後片付けに到達し、rm の後で `.part` が復活してしまいうる。
        // （開くのに失敗した場合はストリームが自壊し、`once` が reject して catch に入る。）
        const destination = createWriteStream(partPath, { mode: 0o600 });
        await once(destination, 'open');
        await pipeline(source, counter, destination);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err instanceof OmniDownloadError) throw err;
        // Same identifiability rule as the header path: the idle abort
        // reaches here as an AbortError whose message hides the reason.
        // ヘッダー経路と同じ識別のルール: アイドルによる abort は、理由を隠したメッセージの
        // AbortError としてここに届く。
        if (idleAbort.signal.aborted) {
          throw new OmniDownloadError(
            `Download stalled from ${new URL(currentUrl).hostname}: no data ` +
              `for ${idleTimeoutMs / 1000}s`,
          );
        }
        // Write-stream failures embed the absolute `.part` path in their
        // message; scrub before interpolating (same contract as mkdir above).
        // 書き込みストリームの失敗メッセージには `.part` の絶対パスが埋め込まれるので、埋め込む前に
        // 除去する（上の mkdir と同じ契約）。
        throw new OmniDownloadError(
          `Download interrupted from ${new URL(currentUrl).hostname}: ${
            err instanceof Error
              ? scrubPathsFromMessage(err.message)
              : String(err)
          }`,
          { cause: err },
        );
      } finally {
        clearTimeout(idleTimer);
      }

      debugLogger.debug(
        `downloaded ${written} bytes from ${new URL(currentUrl).hostname}`,
      );
      return { partPath };
    }
  } catch (err) {
    // 【補足】どんな失敗でも中途半端な .part を削除してから再 throw する。
    await fs.rm(partPath, { force: true });
    throw err;
  } finally {
    // The agent owns a live connection pool; the streaming read above needs it
    // open until the body is fully consumed, so it can only be closed here.
    // エージェントは生きた接続プールを持っている。上のストリーミング読み込みは本文を最後まで消費する
    // までそれを開いておく必要があるので、閉じられるのはここだけ。
    await dispatcher?.close().catch(() => {});
  }
}

import { buildSessionPathname } from '../utils/sessionPath';
import { clearSplitSessions } from '../utils/splitUrl';

// 【補足】このファイルの役割: Web Shell（ブラウザ側 UI）が接続する daemon（`qwen serve` が
// 起動するローカル/リモートのサーバー）の「接続先オリジン」と「認証トークン」を扱うユーティリティ群。
// - URL の `?daemon=` / `?fanout=` から接続先を読み取り、許可できるオリジンかを検証する。
// - `#token=` / `?token=` / sessionStorage / 親フレームの postMessage からトークンを取得・保存する。
// - 別 daemon への切り替え（navigateToDaemon）で URL を組み立て直してページ遷移する。
// 主な利用元: client/main.tsx（起動時のトークン取得・URL 掃除）、client/App.tsx、
// client/config/daemon-target.tsx、client/config/remote-connections.ts、remote-workspace-add.ts。
// 【補足】`typeof window === 'undefined'` のガードが多いのは、SSR やテスト環境など
// ブラウザの window が存在しない場所から呼ばれても例外を投げずに既定値へ縮退させるため。

// 【補足】URL の `?daemon=` で指定された接続先オリジンを返す。未指定・不正なら空文字
// （= ページ自身のオリジンの daemon を使う、という意味で呼び出し側が扱う）。
export function getDaemonBaseUrl(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  const raw = new URLSearchParams(window.location.search).get('daemon') || '';
  if (!raw) return '';
  return getAllowedDaemonOrigin(raw);
}

/**
 * Repeated `?fanout=` values validated into daemon origins. Fanout params
 * name the hosts this page connects to simultaneously (multi-daemon view,
 * #13727): the served CSP covers exactly the `daemon` + `fanout` set, so a
 * focused-host switch inside that set never reloads the document. The page
 * origin is dropped — `'self'` already covers it.
 *
 * 日本語
 * 繰り返し指定された `?fanout=` の値を検証し、daemon オリジンの配列にしたもの。fanout パラメータは
 * このページが同時に接続するホスト群を表す（マルチ daemon ビュー、#13727）。配信される CSP
 * （Content Security Policy）はちょうど `daemon` + `fanout` の集合をカバーするので、その集合内で
 * フォーカス中のホストを切り替えてもドキュメントの再読み込みは発生しない。ページ自身のオリジンは
 * 除外する（`'self'` がすでにカバーしているため）。
 * 【補足】Set で重複を除いてから配列化している。呼び出し元は client/config/host-fanout.ts など。
 */
export function getFanoutOrigins(): string[] {
  if (typeof window === 'undefined') return [];
  const seen = new Set<string>();
  for (const raw of new URLSearchParams(window.location.search).getAll(
    'fanout',
  )) {
    const origin = getAllowedDaemonOrigin(raw);
    if (origin && origin !== window.location.origin) seen.add(origin);
  }
  return [...seen];
}

/**
 * Point the URL's `fanout` params at exactly `origins`, preserving every
 * other param. `replaceState` only: this cannot widen the CURRENT document's
 * CSP (the header is fixed at load) — it keeps the NEXT load in sync, so the
 * host set stays covered without a reload. A newly-connected host therefore
 * navigates once before it can be used; every switch after that is in-app.
 *
 * 日本語
 * URL の `fanout` パラメータを `origins` とちょうど一致するように書き換え、他のパラメータはすべて
 * 保持する。`replaceState` のみを使う: これで「現在の」ドキュメントの CSP を広げることはできない
 * （ヘッダーは読み込み時に確定している）が、「次の」読み込みと同期させるので、再読み込み後も
 * ホスト集合がカバーされ続ける。したがって新しく接続したホストは使えるようになるまでに一度だけ
 * ページ遷移が必要で、それ以降の切り替えはすべてアプリ内で完結する。
 * 【補足】集合が既に一致していれば何もしない（不要な history 更新を避ける）。
 */
export function syncFanoutParams(origins: readonly string[]): void {
  if (typeof window === 'undefined') return;
  const seen = new Set(
    origins.filter((origin) => origin !== window.location.origin),
  );
  const url = new URL(window.location.href);
  const current = new Set(url.searchParams.getAll('fanout'));
  if (
    current.size === seen.size &&
    [...seen].every((origin) => current.has(origin))
  ) {
    return;
  }
  url.searchParams.delete('fanout');
  for (const origin of seen) url.searchParams.append('fanout', origin);
  window.history.replaceState(window.history.state, '', url);
}

// 【補足】ホスト名がループバック（localhost / ::1 / 127.x.x.x）かを判定する。
// 127.0.0.0/8 全体を 4 オクテットの数字チェックで判定している。
function isLoopbackHostname(hostname: string): boolean {
  const ipv4 = hostname.split('.');
  return (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    (ipv4.length === 4 &&
      ipv4[0] === '127' &&
      ipv4.slice(1).every((part) => /^\d+$/u.test(part) && Number(part) <= 255))
  );
}

/**
 * Whether host-local affordances are safe to offer here: true only when this
 * page was served from a loopback host AND the shell is not pointed at a
 * different daemon origin. Deliberately narrower than "the browser and the
 * daemon are on the same machine": it is the same-origin form of that question.
 * A remote browser reaching a forwarded loopback daemon is excluded because its
 * page host is not loopback, and an explicit `?daemon=` naming another origin
 * is treated as remote even when that origin is loopback too — the shell cannot
 * prove a same-machine pair from a different origin.
 *
 * 日本語
 * ホストローカルな機能（同じマシンのファイル操作など）を提供してよいかどうか。このページが
 * ループバックホストから配信され、かつシェルが別の daemon オリジンを向いていない場合にのみ true。
 * 「ブラウザと daemon が同じマシン上にある」よりも意図的に狭い条件で、その問いを同一オリジンの
 * 形で判定している。転送されたループバック daemon に接続するリモートブラウザは、ページのホストが
 * ループバックでないので除外される。また、別オリジンを指す明示的な `?daemon=` は、そのオリジンが
 * ループバックであってもリモート扱いにする — 異なるオリジンからは同一マシンであることを証明できない。
 */
export function isLocalDaemon(): boolean {
  if (typeof window === 'undefined') return false;
  const base = getDaemonBaseUrl();
  if (base && base !== window.location.origin) return false;
  return isLoopbackHostname(window.location.hostname);
}

/**
 * Whether the connected daemon is the page's own origin. This gates the
 * browser-local file bridge: widening `?daemon=` past loopback made a
 * cross-origin target reachable for every consumer, and handing a client
 * directory to a remote daemon contradicts the bridge's "files stay on your
 * computer" promise. Keyed on the daemon's identity relative to the page —
 * never on loopback-ness — so the documented same-origin SSH-tunnel
 * deployment keeps working.
 *
 * 日本語
 * 接続中の daemon がページ自身のオリジンかどうか。これはブラウザローカルのファイルブリッジ
 * （file bridge）の利用可否を決める: `?daemon=` をループバック以外にも広げたことで、すべての利用箇所
 * からクロスオリジンの接続先に到達できるようになった。クライアント側のディレクトリをリモート
 * daemon に渡すのは、ブリッジの「ファイルはあなたのコンピューターに留まる」という約束に反する。
 * ループバックかどうかではなく、ページに対する daemon の同一性で判定するので、ドキュメント化
 * された同一オリジンの SSH トンネル構成は引き続き動作する。
 * 【補足】`baseUrl` が空・undefined ならページのオリジンとみなす。URL として解釈できなければ false。
 */
export function isPageOriginDaemon(baseUrl: string | undefined): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      new URL(baseUrl || window.location.origin, window.location.origin)
        .origin === window.location.origin
    );
  } catch {
    return false;
  }
}

// 【補足】トークンのメモリ内キャッシュ。キーは daemonTokenStorageKey() の結果
// （ページ自身のオリジンなら 'qwen-daemon-token'、別オリジンなら 'qwen-daemon-token:<origin>'）。
// Java でいう static なモジュールスコープの Map で、ページを再読み込みすると消える。
const cachedDaemonTokens = new Map<string, string>();
// 【補足】ブラウザ拡張（親フレーム）から postMessage で送られる認証メッセージの type 値。
const DAEMON_AUTH_MESSAGE_TYPE = 'qwen-daemon-auth';
const DEFAULT_TOKEN_MESSAGE_TIMEOUT_MS = 2500;
const DAEMON_TOKEN_STORAGE_KEY = 'qwen-daemon-token';

// 【補足】daemon のオリジンごとにトークン保存キーを分ける。これにより複数 daemon の
// トークンが混ざらない（別オリジンのトークンをページ自身の daemon に送ってしまう事故を防ぐ）。
function daemonTokenStorageKey(baseUrl?: string): string {
  // Total by contract: callers include the boot path, and the module must
  // degrade rather than throw. An opaque-origin document (file://, srcdoc,
  // about:blank) has origin 'null' and window.location.href is not a usable
  // base; a window-less caller has no location at all. Both fall back to the
  // single (page-origin) key, which is the pre-persistence behavior.
  //
  // 日本語
  // 契約上「全域関数（total）」であり例外を投げない: 呼び出し元には起動処理も含まれるので、
  // このモジュールは例外ではなく縮退で対処しなければならない。不透明オリジン（opaque origin）の
  // ドキュメント（file://、srcdoc、about:blank）はオリジンが 'null' で、window.location.href は
  // 基準 URL として使えない。window の無い呼び出し元にはそもそも location が無い。どちらも単一の
  // （ページオリジン用の）キーにフォールバックする。これは永続化導入前と同じ挙動。
  if (typeof window === 'undefined') return DAEMON_TOKEN_STORAGE_KEY;
  try {
    const pageOrigin = new URL(window.location.href).origin;
    // baseUrl / getDaemonBaseUrl() are absolute origins by construction (see
    // getAllowedDaemonOrigin), so no base argument is needed here.
    // 日本語: baseUrl / getDaemonBaseUrl() は構築上必ず絶対オリジン（getAllowedDaemonOrigin を参照）
    // なので、ここで基準 URL 引数は不要。
    const daemonOrigin = new URL(baseUrl || getDaemonBaseUrl() || pageOrigin)
      .origin;
    return daemonOrigin === pageOrigin
      ? DAEMON_TOKEN_STORAGE_KEY
      : `${DAEMON_TOKEN_STORAGE_KEY}:${daemonOrigin}`;
  } catch {
    return DAEMON_TOKEN_STORAGE_KEY;
  }
}

// sessionStorage access can throw (privacy modes, storage-disabled
// embeds); the token flow must degrade to the pre-persistence behavior
// rather than break page load.
//
// 日本語
// sessionStorage へのアクセスは例外を投げることがある（プライバシーモード、ストレージが無効な
// 埋め込みなど）。トークン処理はページ読み込みを壊すのではなく、永続化導入前の挙動へ縮退すべき。
function readStoredDaemonToken(key: string): string | undefined {
  try {
    return window.sessionStorage.getItem(key) || undefined;
  } catch {
    return undefined;
  }
}

// 【補足】トークンをメモリキャッシュと sessionStorage の両方に保存する。空文字を渡すと削除
// （ログアウト・トークン無効化に相当）。呼び出し元: client/config/pairing.ts の
// exchangePairingCode()、本ファイルの navigateToDaemon() / getDaemonToken() など。
export function persistDaemonToken(token: string, baseUrl?: string): void {
  const key = daemonTokenStorageKey(baseUrl);
  if (!token) {
    cachedDaemonTokens.delete(key);
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Storage unavailable; the in-memory copy is already cleared.
      // 日本語: ストレージが使えない。メモリ内のコピーはすでに消去済み。
    }
    return;
  }
  cachedDaemonTokens.set(key, token);
  try {
    window.sessionStorage.setItem(key, token);
  } catch {
    // Storage unavailable — the token still works for this load via the
    // in-memory cache; a refresh will lose it, matching the old behavior.
    // 日本語: ストレージが使えない — この読み込みの間はメモリキャッシュ経由でトークンは
    // 有効だが、再読み込みすると失われる（以前の挙動と同じ）。
  }
}

/**
 * The one parse of the URL token grammar: `#token=` (preferred — unlike a
 * query param it is never sent to the server, so it stays out of access logs
 * and Referer headers; this is what `qwen serve --open` uses) with `?token=`
 * as legacy fallback (the dev launcher, hand-built URLs). Shared by
 * `getDaemonToken()` (which caches and persists the result) and
 * `hasReloadSurvivableDaemonToken()` (which must not touch the cache), so the
 * accepted spellings can never drift apart.
 *
 * 日本語
 * URL 上のトークン表記を解析する唯一の場所: `#token=`（推奨 — クエリパラメータと違いフラグメントは
 * サーバーに送信されないので、アクセスログや Referer ヘッダーに残らない。`qwen serve --open` が
 * 使うのはこちら）を優先し、`?token=` はレガシーなフォールバック（開発用ランチャーや手で組み立てた
 * URL 向け）。`getDaemonToken()`（結果をキャッシュ・永続化する）と
 * `hasReloadSurvivableDaemonToken()`（キャッシュに触れてはならない）の両方が共有するので、
 * 受け付ける表記が両者で食い違うことはない。
 */
function readTokenFromLocation(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const fromHash = new URLSearchParams(
    window.location.hash.replace(/^#/, ''),
  ).get('token');
  return (
    fromHash ||
    new URLSearchParams(window.location.search).get('token') ||
    undefined
  );
}

/**
 * Whether a fresh load of this page could still authenticate: a token in the
 * URL or in the per-tab persisted copy survives a reload. Retry affordances
 * that reload the page must check this first — when the token lives only in
 * this module's memory (URL stripped at boot, persist threw), a reload
 * strands the shell unauthenticated. Must not consult `getDaemonToken()`:
 * its in-memory cache always reports a token after boot.
 *
 * 日本語
 * このページを新たに読み込み直しても認証できるかどうか: URL 内のトークン、またはタブ単位で永続化
 * されたコピーは再読み込み後も残る。ページを再読み込みする「再試行」系の UI は、まずこれを確認
 * しなければならない — トークンがこのモジュールのメモリにしか無い場合（起動時に URL から除去済みで、
 * 永続化が例外で失敗した場合）、再読み込みするとシェルは未認証のまま取り残される。
 * `getDaemonToken()` を参照してはならない: そのメモリキャッシュは起動後なら常にトークンありと答えるため。
 */
export function hasReloadSurvivableDaemonToken(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    readTokenFromLocation() !== undefined ||
    readStoredDaemonToken(daemonTokenStorageKey()) !== undefined
  );
}

// 【補足】指定 daemon（省略時は現在の接続先）のトークンを取得する。探索順は
// 1. メモリキャッシュ → 2. URL（`#token=` / `?token=`。現在の接続先のキーと一致する場合のみ）
// → 3. sessionStorage。URL のトークンは別オリジン用のキーには流用しない（他 daemon への漏洩防止）。
export function getDaemonToken(baseUrl?: string): string | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const key = daemonTokenStorageKey(baseUrl);
  const cached = cachedDaemonTokens.get(key);
  if (cached) return cached;
  const fromUrl =
    key === daemonTokenStorageKey() ? readTokenFromLocation() : undefined;
  if (fromUrl) {
    // Persist per-tab so the token survives navigations that do not carry it.
    // sessionStorage (not localStorage) keeps the token scoped to this tab and
    // cleared when the tab closes.
    //
    // 日本語
    // トークンを運ばないページ遷移の後でも残るよう、タブ単位で永続化する。
    // localStorage ではなく sessionStorage を使うことで、トークンはこのタブに閉じ、
    // タブを閉じると消える。
    persistDaemonToken(fromUrl, baseUrl);
    return fromUrl;
  }
  // Refresh path: the URL was already cleaned on the first load — fall
  // back to the per-tab persisted copy.
  // 日本語: 再読み込み時の経路: URL は初回読み込み時にすでに掃除されている — タブ単位で
  // 永続化したコピーにフォールバックする。
  const stored = readStoredDaemonToken(key);
  if (stored) cachedDaemonTokens.set(key, stored);
  return stored;
}

// 【補足】Web Shell がブラウザ拡張の iframe 内に埋め込まれている場合に、親フレーム（拡張）から
// postMessage で届くトークンを最大 timeoutMs 待つ。client/main.tsx の起動処理から呼ばれる。
// 安全のための条件:
// 1. 自分が最上位ウィンドウ（parent === window）なら待たずに undefined。
// 2. 接続先がページ自身のオリジンでなければ undefined（別 daemon 用のトークンは受け取らない）。
// 3. 送信元が親フレームで、かつ chrome-extension:// / moz-extension:// のオリジンであるメッセージだけ受理。
// `settled` フラグで、メッセージ受信とタイムアウトのどちらか先に来た方だけが Promise を解決する。
export function waitForDaemonTokenMessage(
  timeoutMs = DEFAULT_TOKEN_MESSAGE_TIMEOUT_MS,
): Promise<string | undefined> {
  if (typeof window === 'undefined' || window.parent === window) {
    return Promise.resolve(undefined);
  }
  const key = daemonTokenStorageKey();
  if (key !== DAEMON_TOKEN_STORAGE_KEY) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (token: string | undefined): void => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      if (token) cachedDaemonTokens.set(key, token);
      resolve(token);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== window.parent) return;
      if (
        !event.origin.startsWith('chrome-extension://') &&
        !event.origin.startsWith('moz-extension://')
      ) {
        return;
      }
      const data = event.data as { type?: unknown; token?: unknown };
      if (data?.type !== DAEMON_AUTH_MESSAGE_TYPE) return;
      const token = typeof data.token === 'string' ? data.token : '';
      finish(token.trim() || undefined);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    window.addEventListener('message', onMessage);
  });
}

// 【補足】起動時にトークンを読み取った後、アドレスバー・履歴からトークンを消す
// （画面共有やブックマークでの漏洩防止）。`?token=` と `#token=` の両方を対象にし、
// 実際に変更があった場合だけ history.replaceState で URL を差し替える。
export function removeDaemonTokenFromUrl(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  let changed = false;
  if (url.searchParams.has('token')) {
    url.searchParams.delete('token');
    changed = true;
  }
  if (url.hash) {
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    if (hashParams.has('token')) {
      hashParams.delete('token');
      const rest = hashParams.toString();
      url.hash = rest ? `#${rest}` : '';
      changed = true;
    }
  }
  if (changed) window.history.replaceState(window.history.state, '', url);
}

export function getDaemonAuthHeaders(): HeadersInit | undefined {
  const token = getDaemonToken();
  return token ? { Authorization: `Bearer ${token}` } : undefined;
}

// 【補足】ユーザー入力や URL パラメータの文字列を検証し、接続先として許可できる daemon の
// オリジン（例: `https://host:4170`）を返す。不正なら空文字。拒否する条件:
// - http/https 以外のスキーム
// - ユーザー名・パスワード付き、パス（`/` 以外）・クエリ・フラグメント付き
// - ホスト名に想定外の文字を含む
// - 角括弧付き IPv6 リテラルでページ自身のオリジンでないもの（下の英語コメント参照）
// CSP の connect-src に載せる値としても使われるため、厳格にオリジンだけを許す。
export function getAllowedDaemonOrigin(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      !/^[a-z0-9._\-[\]:]+$/iu.test(parsed.hostname)
    ) {
      return '';
    }
    // A bracketed IPv6 literal is not a valid CSP host-source (CSP3 host-part
    // excludes '[', ']' and ':'). The invalid source expression is ignored
    // while the rest of connect-src stays in effect, so a remote
    // http://[::1]:4170 target remains blocked and the gate would loop on
    // "unreachable" with only a console violation as evidence. Exempt the
    // page's own origin: 'self' covers it, and qwen serve --hostname '[::1]'
    // is a documented deployment.
    //
    // 日本語
    // 角括弧付きの IPv6 リテラルは CSP の host-source として有効ではない（CSP3 の host-part は
    // '['、']'、':' を含まない）。無効なソース式は無視され、connect-src の残りは有効なままなので、
    // リモートの http://[::1]:4170 という接続先はブロックされ続け、ゲート画面はコンソールの違反
    // ログだけを手がかりに「到達不能」を繰り返すことになる。ページ自身のオリジンは例外とする:
    // 'self' がカバーしており、qwen serve --hostname '[::1]' はドキュメント化された構成だから。
    if (
      parsed.hostname.startsWith('[') &&
      typeof window !== 'undefined' &&
      parsed.origin !== window.location.origin
    ) {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

// 【補足】HTTPS のページから HTTP の daemon に接続しようとしている（混在コンテンツ /
// mixed content としてブラウザにブロックされる）かを判定する。ループバックと `.localhost` は
// ブラウザが安全なコンテキストとして扱うので対象外。UI で警告を出すために使われる【推測】。
export function isDaemonMixedContent(daemonOrigin: string): boolean {
  if (typeof window === 'undefined' || window.location.protocol !== 'https:') {
    return false;
  }
  const target = new URL(daemonOrigin || window.location.origin);
  return (
    target.protocol === 'http:' &&
    !isLoopbackHostname(target.hostname) &&
    !target.hostname.endsWith('.localhost')
  );
}

// 【補足】別の daemon へ切り替えるための遷移先 URL を組み立てる。現在の URL を基に、
// セッション/ワークスペース固有のパラメータ（workspace, context, split, token など）とハッシュを
// 落とし、パスをセッション無しの形に戻したうえで `?daemon=` を設定（ページ自身のオリジンなら削除）する。
// 接続先が不正なら undefined。
export function buildDaemonConnectionUrl(
  raw: string,
  currentHref: string,
): string | undefined {
  const daemonOrigin = getAllowedDaemonOrigin(raw);
  if (!daemonOrigin) return undefined;
  const url = new URL(currentHref);
  url.pathname = buildSessionPathname(url.pathname, undefined);
  url.searchParams.delete('workspace');
  url.searchParams.delete('context');
  url.searchParams.delete('addWorkspace');
  url.searchParams.delete('workspaceReturn');
  url.searchParams.delete('addRemoteWorkspace');
  url.searchParams.delete('token');
  // Session-scoped like the rest: a `?split=` deep link names sessions of the
  // daemon being left behind.
  // 日本語: 他と同様にセッション単位の値: `?split=` のディープリンクは、離れようとしている
  // daemon のセッションを指しているため削除する。
  url.searchParams.delete('split');
  if (daemonOrigin === url.origin) {
    url.searchParams.delete('daemon');
  } else {
    url.searchParams.set('daemon', daemonOrigin);
  }
  url.hash = '';
  return url.toString();
}

// Target confirmation is separate from the persistent Connections catalog:
// only the last confirmed origin is trusted automatically in this tab.
//
// 日本語
// 接続先の確認状態は、永続的な「接続先一覧（Connections カタログ）」とは別管理:
// このタブで自動的に信頼されるのは、最後に確認されたオリジン 1 つだけ。
// 【補足】`?daemon=` 付きのリンクを踏まされて見知らぬ daemon に勝手に接続することを防ぐため、
// client/main.tsx は isKnownDaemonTarget() が false の場合に確認画面を出す。
const DAEMON_TARGET_CONFIRMATION_KEY = 'qwen-daemon-target-confirmed';

export function confirmDaemonTarget(origin: string): void {
  try {
    window.sessionStorage.setItem(DAEMON_TARGET_CONFIRMATION_KEY, origin);
  } catch {
    // Without storage the next load asks for confirmation again.
    // 日本語: ストレージが無い場合、次の読み込みで再度確認を求める。
  }
}

// 【補足】ページ自身のオリジン、またはこのタブで最後に確認したオリジンなら true。
export function isKnownDaemonTarget(origin: string): boolean {
  if (origin === window.location.origin) return true;
  try {
    return (
      window.sessionStorage.getItem(DAEMON_TARGET_CONFIRMATION_KEY) === origin
    );
  } catch {
    return false;
  }
}

// 【補足】指定した daemon へ接続先を切り替える（多くの場合ページ遷移を伴う）。
// 戻り値は遷移/再読み込みを開始したら true、開始できなかったら false。
// - token: 渡された場合、遷移先 daemon 用に保存してから遷移する。
// - options.continueFlow: 遷移後に続ける UI フロー。'workspace' なら `?addRemoteWorkspace=browse`、
//   'connection' なら `?addRemoteConnection=verify` を付けて、遷移先でダイアログを再開させる。
// 処理の流れ:
// 1. 遷移先 URL を組み立て、トークン保存・接続先確認（confirmDaemonTarget）を行う。
// 2. 既に同じ接続先を使用中なら、URL を作り直さずに再読み込みだけする（開いているセッションを保つ）。
// 3. 別の接続先なら split 状態を消去し、トークン保存に成功していることを確認してから location.assign。
// 呼び出し元: client/config/remote-connections.ts、remote-workspace-add.ts、client/App.tsx。
export function navigateToDaemon(
  raw: string,
  token?: string,
  options?: {
    continueFlow?: 'workspace' | 'connection';
  },
): boolean {
  const daemonOrigin = getAllowedDaemonOrigin(raw);
  const builtUrl = buildDaemonConnectionUrl(raw, window.location.href);
  if (!daemonOrigin || !builtUrl) return false;
  const nextUrl = new URL(builtUrl);
  const continuation =
    options?.continueFlow === 'workspace'
      ? (['addRemoteWorkspace', 'browse'] as const)
      : options?.continueFlow === 'connection'
        ? (['addRemoteConnection', 'verify'] as const)
        : undefined;
  if (continuation) {
    nextUrl.searchParams.set(continuation[0], continuation[1]);
  }
  // 【補足】`as const` はタプルをリテラル型の読み取り専用タプルとして推論させる TypeScript の構文
  // （Java には無い。ここでは [パラメータ名, 値] の組を型安全に保持するため）。
  // Read before the assign: getDaemonBaseUrl() follows the live URL.
  // 日本語: assign の前に読むこと: getDaemonBaseUrl() は現在の URL に追従するため。
  const previousDaemonOrigin = getDaemonBaseUrl() || window.location.origin;
  if (token !== undefined) persistDaemonToken(token.trim(), daemonOrigin);
  confirmDaemonTarget(daemonOrigin);
  // A `?daemon=` that does not resolve still has to be rewritten away. Without
  // this the gate's "return to local workspaces" escape hatch — which targets
  // the page origin, and `getDaemonBaseUrl()` reports the page origin for an
  // unresolvable override — would reload the same invalid URL and loop.
  //
  // 日本語
  // 解決できない `?daemon=` であっても URL から書き換えて取り除く必要がある。これが無いと、
  // ゲート画面の「ローカルのワークスペースに戻る」という脱出口 — 接続先はページ自身のオリジンで、
  // 解決できない指定に対して `getDaemonBaseUrl()` はページのオリジン相当（空文字）を返す — が
  // 同じ不正 URL を再読み込みしてループしてしまう。
  const requestedOverride = new URLSearchParams(window.location.search).get(
    'daemon',
  );
  const urlAlreadyNamesTarget =
    requestedOverride === null ||
    getAllowedDaemonOrigin(requestedOverride) === daemonOrigin;
  if (daemonOrigin === previousDaemonOrigin && urlAlreadyNamesTarget) {
    // Reconnecting to the target already in use. `nextUrl` is built for a
    // target CHANGE: it resets the pathname and drops `?workspace=`,
    // `?context=`, `?split=` and the hash, so assigning it would reboot the
    // shell out of the open session that a plain refresh keeps. The current URL
    // already names this target, and boot has already scrubbed any `?token=`
    // from it — so reloading is exactly the plain refresh this case means.
    // Unless the credential cannot outlive it: with storage disabled the
    // reloaded page would boot with no token at all, so stay on this one.
    //
    // 日本語
    // 既に使用中の接続先への再接続。`nextUrl` は接続先の「変更」用に組み立てられている: パスを
    // リセットし、`?workspace=`、`?context=`、`?split=`、ハッシュを落とすので、これを assign すると
    // 通常の再読み込みなら保たれる開いているセッションからシェルが追い出されてしまう。現在の URL は
    // すでにこの接続先を指しており、起動処理が `?token=` も除去済み — なので再読み込みこそが
    // このケースの意味する「普通のリフレッシュ」そのものになる。
    // ただし資格情報が再読み込み後に残らない場合は別: ストレージが無効だと再読み込み後のページは
    // トークン無しで起動するので、このページに留まる（false を返す）。
    if (token !== undefined && !hasReloadSurvivableDaemonToken()) return false;
    if (continuation) {
      const currentUrl = new URL(window.location.href);
      currentUrl.searchParams.set(continuation[0], continuation[1]);
      window.history.replaceState(window.history.state, '', currentUrl);
    }
    window.location.reload();
    return true;
  }
  // The per-tab split set (App.tsx's refresh restore) is session-scoped state
  // for the daemon being left, and a switch back to the page origin leaves one
  // just the same: this navigation stays in the same tab, so the entry would
  // survive and boot the next daemon into a split of sessions it has never had.
  //
  // 日本語
  // タブ単位の分割表示セット（App.tsx の再読み込み時復元）は、離れようとしている daemon の
  // セッション単位の状態であり、ページ自身のオリジンへ戻る切り替えでも同様に「離れる」ことになる:
  // この遷移は同じタブ内で行われるのでエントリが残り、次の daemon を一度も持ったことのない
  // セッションの分割表示で起動させてしまう。だから消去する。
  clearSplitSessions();
  // The fragment belongs to the rejected target, so do not persist it under
  // the page origin's storage key when the escape hatch changes targets.
  //
  // 日本語
  // フラグメントは拒否された接続先のものなので、脱出口で接続先が変わる場合に、それを
  // ページオリジン用のストレージキーで保存してはいけない。
  // 【補足】ここでは「トークンを渡されたのに遷移先用のキーに保存できていない（ストレージ不可）」
  // 場合は遷移しない。遷移後のページがトークン無しで起動して認証できなくなるのを防ぐため。
  if (
    token?.trim() &&
    readStoredDaemonToken(daemonTokenStorageKey(daemonOrigin)) === undefined
  ) {
    return false;
  }
  window.location.assign(nextUrl.toString());
  return true;
}

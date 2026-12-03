#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-side model proxy for a local `/verify-pr` round.
 *
 * A local round needs the same isolation the CI lane provides: the container
 * executes untrusted PR code, so the real model credential must stay outside
 * it. This proxy holds the real key on the host and lets the container reach
 * the model with a per-run bearer token instead. It mirrors the CI lane's
 * inline proxy (qwen-triage.yml `start_openai_proxy`), with changes the local
 * shape needs: the listen address is a flag (a container cannot reach the
 * host's loopback, so bind the Docker bridge address instead), and the
 * coordinates are printed as one JSON line for the maintainer to consume.
 * Hop-by-hop request headers are stripped rather than forwarded.
 * The printed baseUrl uses the listen address, so bind the address clients
 * dial — 0.0.0.0 listens on every interface but is not a dialable URL.
 *
 * The CI lane deliberately keeps its own inline copy: the proxy handles the
 * real key, so it must not execute a script from the PR-head checkout.
 *
 * Usage (from a trusted checkout, never the PR-head tree — this process holds
 * the real key and a PR can rewrite a script in its own checkout):
 *   if [ -t 0 ]; then
 *     read -rsp 'REVIEW_OPENAI_API_KEY: ' REVIEW_OPENAI_API_KEY; echo
 *   else
 *     IFS= read -r REVIEW_OPENAI_API_KEY \
 *       < ~/.config/qwen-verify/review-openai-key
 *   fi
 *   export REVIEW_OPENAI_API_KEY
 *   REVIEW_OPENAI_BASE_URL=<url> \
 *     node <trusted-clone>/scripts/verify-pr-model-proxy.mjs \
 *       [--listen <host>]
 *
 * Reading the key from a terminal when one exists and from a file otherwise
 * keeps it out of shell history (an inline assignment is recorded) and keeps
 * an agent-driven run, whose shell has no TTY, from blocking on `read`.
 *
 * Options:
 *   --listen <host>  address to bind (default 127.0.0.1; use the Docker
 *                    bridge address, e.g. 172.17.0.1, for container clients).
 *                    The port is always ephemeral: a fixed port is a binding
 *                    race the CI lane avoids too.
 *
 * Environment:
 *   REVIEW_OPENAI_BASE_URL    upstream base URL, may carry a path prefix
 *   REVIEW_OPENAI_API_KEY     the real key; never leaves this process
 *   QWEN_VERIFY_PROXY_TOKEN   bearer clients must present (default: random)
 *
 * On readiness, prints one JSON line: {port, baseUrl, token, nonce}. Give the
 * container `baseUrl` as the provider base URL and `token` as its credential;
 * `GET /__health` echoes `nonce`. Only `POST <basePath>/chat/completions` is
 * relayed — the path is matched exactly, not as a suffix.
 *
 * 日本語
 * ローカルで `/verify-pr`（PR 検証）を 1 ラウンド回すときに、ホスト側で動かすモデル用プロキシ。
 *
 * ローカル実行でも CI レーンと同じ隔離が必要になる。コンテナは信頼できない PR のコードを
 * 実行するため、本物のモデル認証情報（API キー）はコンテナの外に置いておかなければならない。
 * このプロキシは本物のキーをホスト側で保持し、コンテナにはラン（実行）ごとの
 * Bearer トークンでモデルへアクセスさせる。CI レーンのインラインプロキシ
 * （qwen-triage.yml の `start_openai_proxy`）を写したものだが、ローカル向けに次の点を変えている:
 * 待ち受けアドレスをフラグで指定できる（コンテナからはホストのループバックに届かないため、
 * Docker ブリッジのアドレスに bind する）、接続情報を 1 行の JSON で出力してメンテナーが
 * 受け取れるようにする。ホップバイホップ（hop-by-hop）のリクエストヘッダーは転送せず除去する。
 * 出力する baseUrl は待ち受けアドレスから作るので、クライアントが接続しに行くアドレスに
 * bind すること。0.0.0.0 は全インターフェースで待ち受けるが、接続先 URL としては使えない。
 *
 * CI レーンは意図的に独自のインラインコピーを持ち続ける。プロキシは本物のキーを扱うので、
 * PR の HEAD をチェックアウトしたツリーにあるスクリプトを実行してはならないからである。
 *
 * 使い方（信頼できるチェックアウトから実行すること。PR-head のツリーからは絶対に実行しない。
 * このプロセスは本物のキーを持ち、PR は自分のチェックアウト内のスクリプトを書き換えられるため）:
 * 上の英語部分のシェル例を参照。
 *
 * 端末（TTY）があれば端末から、なければファイルからキーを読むことで、キーがシェル履歴に
 * 残らず（インライン代入は履歴に記録される）、TTY を持たないエージェント駆動の実行が
 * `read` で止まってしまうことも防ぐ。
 *
 * オプション:
 *   --listen <host>  bind するアドレス（既定 127.0.0.1。コンテナから使う場合は Docker
 *                    ブリッジのアドレス、例: 172.17.0.1 を指定）。ポートは常にエフェメラル
 *                    （OS が空きポートを割り当てる）。固定ポートは bind 競合を招くため CI レーンでも避けている。
 *
 * 環境変数:
 *   REVIEW_OPENAI_BASE_URL    上流（upstream）のベース URL。パスのプレフィックスを含んでもよい
 *   REVIEW_OPENAI_API_KEY     本物のキー。このプロセスの外へは出ない
 *   QWEN_VERIFY_PROXY_TOKEN   クライアントが提示すべき Bearer トークン（既定: ランダム生成）
 *
 * 準備完了時に 1 行の JSON {port, baseUrl, token, nonce} を出力する。コンテナには
 * `baseUrl` をプロバイダーのベース URL、`token` を認証情報として渡す。
 * `GET /__health` は `nonce` をそのまま返す。中継するのは `POST <basePath>/chat/completions` だけで、
 * パスは接尾辞一致ではなく完全一致で判定する。
 *
 * 【補足】全体像（番号付き）:
 *   1. メンテナーが信頼できるクローンからこのスクリプトを起動し、本物の API キーを環境変数で渡す。
 *   2. プロキシはランダムなトークンと nonce を生成し、TCP ポートまたは Unix ソケットで待ち受ける。
 *   3. コンテナ内の qwen はトークンを API キー代わりに使って /chat/completions を呼ぶ。
 *   4. プロキシはトークンを照合し、Authorization ヘッダーを本物のキーに差し替えて上流へ転送、
 *      レスポンス（SSE ストリーム含む）をそのままコンテナへ流し返す。
 *   これにより、PR のコードがコンテナ内で何をしても本物のキーは盗めない。
 *   --socket / --token-file / --max-requests / --vmm-uid / --vmm-gid は VM（microVM）経由の
 *   実行用オプションで、上の Options 欄には載っていない【推測】（verify-pr-vm-*.mjs 系スクリプトから使われる）。
 */

// 【補足】このファイルの役割: `/verify-pr` のローカル実行で、隔離されたコンテナ/VM に本物の
// モデル API キーを渡さずに LLM を使わせるための「認証差し替えプロキシ」。
// CLI として直接起動されるほか、parseArgs / createModelProxy / isTokenFileRevoked などは
// export されており、テスト（scripts/tests 配下【推測】）や VM ライフサイクル系スクリプトから参照される。
// 関連: scripts/verify-pr-vm-collector.mjs（ソケットパス長の検証）、
// scripts/verify-pr-vm-lifecycle.mjs（トークン状態ファイルを revoke する側）。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  lstatSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';
import { isEntryPoint } from './lib/entry-point.js';
import { validateSocketPathLength } from './verify-pr-vm-collector.mjs';

export const DEFAULT_IDLE_TIMEOUT_MS = 240_000;
const MAX_TOKEN_FILE_BYTES = 64 * 1024;

// The qwen client tolerates 240 s of silence inside one stream
// (DEFAULT_STREAM_IDLE_TIMEOUT_MS in the OpenAI content generator), so a
// tighter proxy window would cut a completion its own client would have
// waited out. Keep the default equal; a caller may still pass its own value.
//
// 日本語
// qwen クライアントは 1 本のストリームの中で 240 秒の無通信を許容する（OpenAI コンテンツ
// ジェネレーターの DEFAULT_STREAM_IDLE_TIMEOUT_MS）。プロキシ側の待ち時間をそれより短くすると、
// クライアント自身なら待ち切れたはずの応答を途中で切ってしまう。そのため既定値を同じにしている。
// 呼び出し側は別の値を渡すこともできる。
// 【補足】この説明は上の DEFAULT_IDLE_TIMEOUT_MS（240_000 ミリ秒 = 240 秒）に対するもの。
// `240_000` の `_` は Java と同じく数値の桁区切り。

// RFC 7230 hop-by-hop headers describe the client's connection to us, not the
// upstream one. Forwarding them is never correct, and a copied
// transfer-encoding or expect also fights the framing undici chooses for the
// relayed stream. `host` and `content-length` ride along for the same reason.
//
// 日本語
// RFC 7230 のホップバイホップ（hop-by-hop）ヘッダーは「クライアント→このプロキシ」間の接続を
// 表すもので、上流への接続のものではない。転送するのは常に誤りであり、transfer-encoding や
// expect をコピーすると、undici（Node.js 組み込み fetch の実装）が中継ストリームに選ぶ
// フレーミングと衝突する。`host` と `content-length` も同じ理由で除去対象に含めている。
// 【補足】host を残すとプロキシのアドレスが上流に送られて誤ったホスト名になり、
// content-length は本文をストリームで中継するため fetch 側に計算させる必要がある。
const STRIPPED_REQUEST_HEADERS = [
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
];

// 【補足】コマンドライン引数（process.argv.slice(2)）を解析してオプションオブジェクトを返す。
// 不正な値は例外を投げ、main() がそれを捕まえて終了コード 2 で終わる。
// 主な組み合わせ規則:
//   - --socket（Unix ドメインソケットで待ち受け）と --listen（TCP で待ち受け）は同時指定不可
//   - --vmm-uid と --vmm-gid は必ずペアで、かつ --socket と一緒に使う
//     （ソケットファイルの所有者を VM モニタープロセスのユーザーに変えるため【推測】）
export function parseArgs(argv) {
  const options = { listen: '127.0.0.1' };
  let sawListen = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--listen') {
      const value = argv[++i];
      // An empty value would reach server.listen(port, ''), which binds
      // every interface — past the bridge this proxy is meant to stay on.
      // 空文字を許すと server.listen(port, '') になり、全インターフェースで待ち受けてしまう。
      // このプロキシが留まるべきブリッジの範囲を越えて公開されるため拒否する。
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new Error('--listen requires a value');
      }
      options.listen = value;
      sawListen = true;
    } else if (arg === '--socket') {
      const value = argv[++i];
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new Error('--socket requires a value');
      }
      options.socketPath = value;
    } else if (arg === '--token-file') {
      const value = argv[++i];
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new Error('--token-file requires a value');
      }
      options.tokenFile = value;
    } else if (arg === '--max-requests') {
      const raw = argv[++i];
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error('--max-requests requires a positive integer');
      }
      options.maxRequests = value;
    } else if (arg === '--vmm-uid') {
      const raw = argv[++i];
      const value = Number(raw);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error('--vmm-uid requires a positive integer');
      }
      options.vmmUid = value;
    } else if (arg === '--vmm-gid') {
      const raw = argv[++i];
      const value = Number(raw);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error('--vmm-gid requires a positive integer');
      }
      options.vmmGid = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.socketPath && sawListen) {
    throw new Error('--socket and --listen are mutually exclusive');
  }
  if ((options.vmmUid !== undefined) !== (options.vmmGid !== undefined)) {
    throw new Error('--vmm-uid and --vmm-gid must be provided together');
  }
  if (options.vmmUid !== undefined && !options.socketPath) {
    throw new Error('--vmm-uid and --vmm-gid require --socket');
  }
  return options;
}

/**
 * Fail-closed check against a per-round host token state file (shared with
 * `verify-pr-vm-lifecycle.mjs` `reapOwnership()`). Any missing, symlinked,
 * multi-linked, oversized, malformed, or non-`revoked:false` file is treated
 * as revoked so a deleted or corrupted token record can never fail open.
 *
 * 日本語
 * ラウンドごとのホスト側トークン状態ファイル（`verify-pr-vm-lifecycle.mjs` の
 * `reapOwnership()` と共有）を、フェイルクローズ（fail-closed: 迷ったら拒否側に倒す）で確認する。
 * ファイルが存在しない、シンボリックリンク、ハードリンクが複数、大きすぎる、JSON として不正、
 * または `revoked:false` でない場合はすべて「失効済み」とみなす。こうすることで、トークン記録が
 * 削除・破損しても誤って許可側（fail open）に倒れることがない。
 *
 * 【補足】戻り値 true = 失効（リクエストを拒否すべき）。createModelProxy() のリクエスト処理で
 * 毎回呼ばれるので、ラウンド終了時にライフサイクル側がファイルを書き換える/消すだけで、
 * プロキシを止めなくても即座にアクセスを遮断できる。lstatSync はリンクを辿らずに
 * リンク自体の情報を返すので、シンボリックリンクのすり替え攻撃を検出できる。
 */
export function isTokenFileRevoked(tokenFilePath) {
  let st;
  try {
    st = lstatSync(tokenFilePath);
  } catch {
    return true;
  }
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    st.nlink !== 1 ||
    st.size > MAX_TOKEN_FILE_BYTES
  ) {
    return true;
  }
  try {
    const parsed = JSON.parse(readFileSync(tokenFilePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return true;
    }
    return parsed.revoked !== false;
  } catch {
    return true;
  }
}

// 【補足】Authorization ヘッダーが `Bearer <期待トークン>` と一致するかを判定する。
// timingSafeEqual は比較時間が内容に依存しない定数時間比較で、応答時間の差から
// トークンを 1 文字ずつ推測するタイミング攻撃を防ぐ。長さが違うと timingSafeEqual は
// 例外を投げるため、先に長さを比べている。
function bearerMatches(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const actual = Buffer.from(authHeader.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/** Strips the trailing slashes a base path may carry; `''` means none. （ベースパス末尾のスラッシュを取り除く。`''` はベースパスなしを意味する） */
// 【補足】例: '/v1/' → '/v1'、'/' → ''、undefined → ''。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
export function normalizeBasePath(pathname) {
  const trimmed = (pathname ?? '').replace(/\/+$/, '');
  return trimmed === '/' ? '' : trimmed;
}

/**
 * Assembles the base URL the maintainer hands to the container. A host that
 * carries a colon is an IPv6 literal and needs brackets, or `new URL()`
 * rejects the string downstream.
 *
 * 日本語
 * メンテナーがコンテナに渡すベース URL を組み立てる。ホスト名にコロンを含むなら IPv6 リテラルなので
 * 角括弧で囲む必要がある。囲まないと後段の `new URL()` が文字列を拒否する。
 * 【補足】例: ('172.17.0.1', 41234, '/v1') → 'http://172.17.0.1:41234/v1'、
 * ('::1', 41234) → 'http://[::1]:41234'。
 */
export function formatLocalBaseUrl(listen, port, basePath = '') {
  const host = listen.includes(':') ? `[${listen}]` : listen;
  return `http://${host}:${port}${basePath}`;
}

/**
 * Returns an http.Server that relays only POST /chat/completions to the
 * upstream, replacing the client's bearer token with the real key. The idle
 * watchdog is per-chunk, not total: qwen tolerates minutes of silence inside
 * one stream, so a total cap would cut healthy long completions. It also
 * stays quiet while the downstream is paused — backpressure from a slow but
 * live client is not upstream idleness — and re-arms on 'drain'.
 *
 * 日本語
 * POST /chat/completions だけを上流へ中継し、クライアントの Bearer トークンを本物のキーに
 * 差し替える http.Server を返す。アイドル監視（watchdog）は合計時間ではなくチャンク単位で働く。
 * qwen は 1 本のストリーム内で数分の無通信を許容するので、合計時間で打ち切ると健全な長い応答まで
 * 切ってしまうからである。また、下流（クライアント側）が一時停止している間は監視を発動しない。
 * 遅いが生きているクライアントからの背圧（backpressure）は上流のアイドルではないためで、
 * 'drain' イベントで監視を再開（re-arm）する。
 *
 * 【補足】引数:
 *   - baseUrl / apiKey: 上流のベース URL と本物のキー
 *   - token: クライアントに要求する Bearer トークン、nonce: /__health が返す識別子
 *   - idleTimeoutMs: チャンク間の無通信許容時間
 *   - tokenFile: 指定時は毎リクエストで失効確認する状態ファイルのパス（null なら確認なし）
 *   - maxRequests: 受け付けるリクエスト数の上限（null なら無制限）
 * リクエスト判定の順序: /__health → メソッド・パス（403）→ トークン（401）→ 失効（403）
 *   → リクエスト予算（429）→ 上流へ転送。失敗時は 504（タイムアウト）または 502。
 * 戻り値の server には getStats() が追加され、受理/拒否件数のスナップショットを取れる。
 * 引数は分割代入（destructuring）で受け取り、`= 値` は既定値（Java のオーバーロードの代わり）。
 */
export function createModelProxy({
  baseUrl,
  apiKey,
  token,
  nonce,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  tokenFile = null,
  maxRequests = null,
}) {
  if (!baseUrl || !apiKey || !token || !nonce) {
    throw new Error('baseUrl, apiKey, token and nonce are all required');
  }
  if (
    maxRequests !== null &&
    (!Number.isSafeInteger(maxRequests) || maxRequests <= 0)
  ) {
    throw new Error('maxRequests must be a positive integer when provided');
  }
  if (
    tokenFile !== null &&
    (typeof tokenFile !== 'string' || tokenFile.trim() === '')
  ) {
    throw new Error('tokenFile must be a non-empty path when provided');
  }
  const base = new URL(baseUrl);
  const basePath = normalizeBasePath(base.pathname);
  const stats = {
    acceptedRequests: 0,
    rejectedUnauthorized: 0,
    rejectedRevoked: 0,
    rejectedBudget: 0,
  };

  const server = http.createServer(async (req, res) => {
    if (req.url === '/__health') {
      // Identity, not just liveness: a squatter cannot know the nonce.
      // 生存確認だけでなく本人確認も兼ねる: 同じポートを横取りした別プロセスは nonce を知り得ない。
      // 【補足】/__health は認証不要。nonce は秘密ではなく「このプロキシ本人か」の識別にだけ使う。
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(nonce);
      return;
    }

    let timer;
    try {
      const incoming = new URL(req.url || '/', 'http://127.0.0.1');
      const target = new URL(base.origin);

      // 【補足】上流のベースパス（例: '/v1'）が付いていないリクエストパスには付け足す。
      // 例: basePath='/v1' のとき '/chat/completions' → '/v1/chat/completions'、
      // 既に '/v1/chat/completions' ならそのまま。
      let path = incoming.pathname;
      if (
        basePath &&
        basePath !== '/' &&
        path !== basePath &&
        !path.startsWith(`${basePath}/`)
      ) {
        path = `${basePath}${path.startsWith('/') ? '' : '/'}${path}`;
      }
      target.pathname = path;
      target.search = incoming.search;

      // Exact path, not a suffix: `endsWith('/chat/completions')` would also
      // relay `/admin/chat/completions` to the upstream.
      // 接尾辞ではなく完全一致で比べる: `endsWith('/chat/completions')` だと
      // `/admin/chat/completions` まで上流へ中継してしまう。
      const allowedPath = basePath
        ? `${basePath}/chat/completions`
        : '/chat/completions';
      if (req.method !== 'POST' || target.pathname !== allowedPath) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end(`proxy: only POST ${allowedPath} is allowed\n`);
        return;
      }

      // Only the agent knows this run's token; anything else that finds the
      // port cannot get the key used.
      // このランのトークンを知っているのはエージェントだけ。ポートを見つけた他者が
      // 本物のキーを使わせることはできない。
      if (!bearerMatches(req.headers.authorization, token)) {
        stats.rejectedUnauthorized += 1;
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('proxy: unauthorized\n');
        return;
      }

      if (tokenFile !== null && isTokenFileRevoked(tokenFile)) {
        stats.rejectedRevoked += 1;
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('proxy: token revoked\n');
        return;
      }

      // 【補足】リクエスト予算: 暴走した PR コードが大量にモデルを呼んで課金を膨らませるのを防ぐ上限。
      // 上限到達後は 429（Too Many Requests）を返す。
      if (maxRequests !== null && stats.acceptedRequests >= maxRequests) {
        stats.rejectedBudget += 1;
        res.writeHead(429, { 'content-type': 'text/plain' });
        res.end('proxy: request budget exceeded\n');
        return;
      }
      stats.acceptedRequests += 1;

      const headers = new Headers(req.headers);
      for (const name of STRIPPED_REQUEST_HEADERS) headers.delete(name);
      // RFC 7230 §6.1: a header nominated by Connection is hop-by-hop too,
      // so a client cannot smuggle one through under an unlisted name.
      // RFC 7230 §6.1: Connection ヘッダーで指名されたヘッダーもホップバイホップ扱いになる。
      // これも削除することで、クライアントが一覧にない名前のヘッダーを紛れ込ませて
      // 上流へ送り込むことを防ぐ。
      // 【補足】例: `Connection: x-secret` なら `x-secret` ヘッダーも削除される。
      // 最後に authorization を本物のキーで上書きするのがこのプロキシの核心部分。
      const nominated = String(req.headers.connection ?? '')
        .split(',')
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean);
      for (const name of nominated) headers.delete(name);
      headers.set('authorization', `Bearer ${apiKey}`);

      // 【補足】リクエスト本文は req（Node.js の読み取りストリーム）をそのまま fetch の body に渡し、
      // メモリに溜めずに上流へ流す。ストリームを body にする場合、Node.js の fetch では
      // duplex: 'half' の指定が必須。
      const init = { method: req.method, headers };
      init.body = req;
      init.duplex = 'half';

      // 【補足】アイドル監視の仕組み:
      //   - controller（AbortController）の abort() を呼ぶと進行中の fetch / 本文読み取りが中断される
      //   - arm() はタイマーを張り直す関数。アップロード中のデータ到着、上流からのチャンク受信、
      //     下流の 'drain' のたびに呼ばれ、idleTimeoutMs の間何も起きなければ abort する
      //   - finished が true になった後（正常終了・切断後）は再度張らない
      const controller = new AbortController();
      let body = null;
      let finished = false;
      const arm = () => {
        if (finished) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          // A paused body is downstream backpressure, not upstream silence:
          // the client is alive but slow, and aborting here would cut a
          // healthy completion. The 'drain' listener re-arms this window.
          // 本文ストリームが一時停止しているのは下流の背圧であり、上流の無通信ではない。
          // クライアントは遅いだけで生きているので、ここで中断すると健全な応答を切ってしまう。
          // 'drain' リスナーがこの監視窓を張り直す。
          if (body?.isPaused()) {
            arm();
            return;
          }
          controller.abort();
        }, idleTimeoutMs);
      };
      // Registered before the fetch: a client that disconnects while the
      // upstream headers are still in flight has already emitted 'close', so
      // registering after the response would never abort that request.
      // fetch より前に登録する: 上流のヘッダー待ちの間にクライアントが切断すると 'close' は
      // すでに発火済みになるため、レスポンス受信後に登録したのではそのリクエストを中断できない。
      res.on('close', () => {
        finished = true;
        clearTimeout(timer);
        controller.abort();
      });
      res.on('drain', arm);
      // A slow request UPLOAD is activity too: fetch resolves only on the
      // upstream headers, so without this a large prompt on a slow link
      // would be torn down mid-upload by a window meant for stream silence.
      // 'readable', not 'data': a data listener switches the request to
      // flowing mode and steals the body chunks from the relayed stream.
      // 遅いリクエストのアップロードも「活動」とみなす: fetch は上流のヘッダーを受け取って初めて
      // resolve するので、これがないと遅い回線で大きなプロンプトを送っている最中に、
      // ストリームの無通信用の監視窓で切断されてしまう。
      // 'data' ではなく 'readable' を使う: data リスナーを付けるとリクエストがフローイングモードに
      // 切り替わり、中継ストリームが受け取るべき本文チャンクを横取りしてしまう。
      req.on('readable', arm);
      arm();
      let upstream;
      try {
        upstream = await fetch(target, { ...init, signal: controller.signal });
      } catch (error) {
        // 【補足】ヘッダー受信前に abort された場合（アイドル超過またはクライアント切断）。
        // クライアントがまだ繋がっていれば 504（Gateway Timeout）を返す。それ以外のエラーは
        // 外側の catch に投げ直して 502 にする。
        if (error instanceof Error && error.name === 'AbortError') {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(504, { 'content-type': 'text/plain' });
            res.end('proxy error: upstream request timed out\n');
          }
          return;
        }
        throw error;
      }
      if (res.destroyed) {
        finished = true;
        clearTimeout(timer);
        return;
      }
      // The timer is deliberately NOT cleared here: fetch() resolves on
      // HEADERS, and the armed timer doubles as the first idle window for
      // the body; the per-chunk handler below refreshes it.
      // ここではタイマーをあえて解除しない: fetch() はヘッダー受信時点で resolve するので、
      // 張ってあるタイマーがそのまま本文の最初のアイドル監視窓を兼ねる。
      // 下のチャンクごとのハンドラーがそれを更新していく。
      // 【補足】content-encoding / content-length を除くのは、fetch が圧縮を自動で展開するため。
      // 展開後の本文に元の圧縮形式や長さのヘッダーを付けるとクライアントが誤解釈する。
      const responseHeaders = {};
      upstream.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower !== 'content-encoding' && lower !== 'content-length') {
          responseHeaders[key] = value;
        }
      });
      res.writeHead(upstream.status, responseHeaders);
      if (upstream.body) {
        // 【補足】fetch の body は Web 標準の ReadableStream なので、Node.js の Readable に変換して
        // pipe() で res（クライアントへのレスポンス）へ流す。pipe は背圧を自動で扱う。
        body = Readable.fromWeb(upstream.body);
        const done = () => {
          finished = true;
          clearTimeout(timer);
        };
        body.on('end', done);
        // An idle watchdog firing mid-body aborts the upstream, which
        // surfaces here as an error: tear down the downstream response too.
        // 本文の途中でアイドル監視が発動すると上流が中断され、ここにエラーとして現れる。
        // 下流のレスポンスも破棄する（ヘッダー送信済みなのでステータスは変えられない）。
        body.on('error', () => {
          done();
          res.destroy();
        });
        body.pipe(res);
        body.on('data', arm);
      } else {
        finished = true;
        clearTimeout(timer);
        res.end();
      }
    } catch (error) {
      clearTimeout(timer);
      console.error('proxy upstream failure:', error);
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('proxy error: upstream request failed\n');
    }
  });
  server.getStats = () => ({ ...stats });
  return server;
}

// 【補足】CLI のエントリー処理。戻り値は終了コード（0: 正常、1: 失敗、2: 引数/環境変数の誤り）。
// 2 つの待ち受け形態がある:
//   A. --socket 指定時: Unix ドメインソケットで待ち受け（VM 経由の実行向け【推測】）。
//      シグナル（SIGTERM/SIGINT）を受けるまでプロセスは生き続ける。
//   B. それ以外: TCP のエフェメラルポートで待ち受け、接続情報 JSON を出力する。
// どちらも return 0 した後もサーバーがイベントループを保持するため、プロセスは終了しない。
async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const baseUrl = process.env.REVIEW_OPENAI_BASE_URL;
  const apiKey = process.env.REVIEW_OPENAI_API_KEY;
  if (!baseUrl || !apiKey) {
    process.stderr.write(
      'REVIEW_OPENAI_BASE_URL and REVIEW_OPENAI_API_KEY must both be set\n',
    );
    return 2;
  }
  const token =
    process.env.QWEN_VERIFY_PROXY_TOKEN || randomBytes(24).toString('hex');
  const nonce = randomBytes(24).toString('hex');
  const server = createModelProxy({
    baseUrl,
    apiKey,
    token,
    nonce,
    tokenFile: options.tokenFile ?? null,
    maxRequests: options.maxRequests ?? null,
  });

  // 【補足】ソケットモードの手順:
  //   1. パス長を検証（Unix ソケットのパスには OS ごとの長さ上限がある）
  //   2. 既に何かが存在するパスには bind しない（他人のファイルを上書き・削除しないため）
  //   3. listen 後に dev/ino（デバイス番号・inode 番号）を記録し、ソケットの「身元」を覚える
  //   4. 権限を 0600 にし、必要なら所有者を VMM のユーザーへ変更
  //   5. 終了時は身元が一致する場合に限りソケットファイルを削除する
  //      （途中で別ファイルにすり替えられていたら削除しない）
  if (options.socketPath) {
    const len = validateSocketPathLength(options.socketPath);
    if (!len.ok) {
      process.stderr.write(`model-proxy: ${len.reason}\n`);
      return 2;
    }
    try {
      lstatSync(options.socketPath);
      process.stderr.write(
        `model-proxy: refusing existing socket path ${options.socketPath}\n`,
      );
      return 1;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.socketPath, resolve);
    });
    const socketStat = lstatSync(options.socketPath);
    const socketIdentity = { dev: socketStat.dev, ino: socketStat.ino };
    let socketCleanupFailed = false;
    let socketIdentityChanged = false;
    const removeSocket = () => {
      let st;
      try {
        st = lstatSync(options.socketPath);
      } catch (error) {
        if (error.code !== 'ENOENT') socketCleanupFailed = true;
        return !socketCleanupFailed;
      }
      if (
        !st.isSocket() ||
        st.dev !== socketIdentity.dev ||
        st.ino !== socketIdentity.ino
      ) {
        socketCleanupFailed = true;
        socketIdentityChanged = true;
        process.stderr.write('model-proxy: socket identity changed\n');
        return false;
      }
      try {
        unlinkSync(options.socketPath);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          socketCleanupFailed = true;
          process.stderr.write('model-proxy: unable to remove owned socket\n');
        }
      }
      return !socketCleanupFailed;
    };
    try {
      chmodSync(options.socketPath, 0o600);
      if (
        Number.isInteger(options.vmmUid) &&
        Number.isInteger(options.vmmGid)
      ) {
        chownSync(options.socketPath, options.vmmUid, options.vmmGid);
      }
    } catch (error) {
      removeSocket();
      if (socketIdentityChanged) {
        server.unref();
      } else {
        server.close();
      }
      throw error;
    }
    server.on('close', removeSocket);
    const onSignal = () => {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      removeSocket();
      if (socketIdentityChanged) {
        // libuv uv_pipe_close() unlinks the bound path unconditionally; exit
        // directly so the OS closes our fd without deleting the replacement.
        // libuv の uv_pipe_close() は bind したパスを無条件に unlink する。server.close() を呼ぶと
        // すり替わった別のファイルを消してしまうので、直接 exit して OS に fd を閉じさせ、
        // 置き換え後のファイルは削除しないようにする。
        process.exit(1);
      }
      server.close(() => {
        process.exit(socketCleanupFailed ? 1 : 0);
      });
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    process.stdout.write(
      `${JSON.stringify({ socketPath: options.socketPath, token, nonce })}\n`,
    );
    return 0;
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, options.listen, resolve);
  });
  const { port } = server.address();
  const localBaseUrl = formatLocalBaseUrl(
    options.listen,
    port,
    normalizeBasePath(new URL(baseUrl).pathname),
  );
  // One JSON line, on stdout: the maintainer pastes baseUrl/token into the
  // container's provider configuration. The real key is never printed.
  // stdout に JSON を 1 行出力する: メンテナーは baseUrl/token をコンテナのプロバイダー設定に
  // 貼り付ける。本物のキーは決して出力しない。
  process.stdout.write(
    `${JSON.stringify({ port, baseUrl: localBaseUrl, token, nonce })}\n`,
  );
  return 0;
}

// 【補足】`node verify-pr-model-proxy.mjs` として直接実行されたときだけ main() を動かす
// （Java の main メソッド相当）。テストから import されただけの場合はサーバーを起動しない。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}

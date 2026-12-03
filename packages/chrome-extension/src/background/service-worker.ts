/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Daemon CDP client — the entire extension service worker (Plan C, issue #5626).
 *
 * A dumb CDP-tunnel pipe: connects to the local `qwen serve` daemon's `/acp`
 * WebSocket and bridges `cdp_*` frames into `chrome.debugger` via
 * {@link handleCdpFrame}. No chat UI — chat lives in the daemon web UI.
 *
 * On open we send an ACP `initialize`: the daemon closes the socket on a 30s
 * timeout otherwise, and registers this connection as the CDP bridge at that
 * moment.
 */

// 【補足】このファイルの役割: Chrome 拡張機能（MV3）のサービスワーカー本体。
// （ヘッダー英語説明の訳）デーモン CDP クライアント — 拡張機能のサービスワーカーのすべて（Plan C、issue #5626）。
// 単純な CDP トンネルのパイプであり、ローカル `qwen serve` デーモンの `/acp` WebSocket に接続し、
// `cdp_*` フレームを {@link handleCdpFrame} 経由で `chrome.debugger` に橋渡しする。チャット UI は
// 持たない（チャットはデーモンの Web UI 側にある）。
// 接続が開いたら ACP の `initialize` を送る。送らないとデーモンは 30 秒のタイムアウトでソケットを閉じる。
// また、デーモンはその時点でこの接続を CDP ブリッジとして登録する。
// 【補足】全体の流れ:
//   1. ファイル末尾の start() が /health で到達確認し、バックオフ中でなければ connect() する。
//   2. connect() が `/acp` へ WebSocket を張り、onopen で initialize を送る。
//   3. 受信した cdp_* フレームは cdp-bridge.ts の handleCdpFrame() が chrome.debugger で処理する。
//   4. 切断時は shutdownCdpBridge() でデバッガを外し、scheduleReconnect() で指数バックオフ再接続。
//   5. ワーカーが約 30 秒で停止されても、chrome.alarms のキープアライブで再起動・再接続する。
// 関連ファイル: ./cdp-bridge.ts、../daemon/config.ts、../daemon/discovery.ts、
// ../daemon/reconnect-backoff.ts、./browser-use-bridge.js（副作用 import で読み込まれる）。
// デーモン側の対応実装: packages/cli/src/serve/acp-http/index.ts。

import {
  isCdpBridgeFrame,
  handleCdpFrame,
  shutdownCdpBridge,
} from './cdp-bridge';
import { getDaemonConfig } from '../daemon/config.js';
import { checkDaemonHealth } from '../daemon/discovery.js';
import { isBackingOff, recordFailure } from '../daemon/reconnect-backoff.js';
// 【補足】値を受け取らない「副作用のみの import」。browser-use-bridge.js はトップレベルで
// chrome.runtime のイベントリスナー等を登録するため、読み込むだけで機能が有効になる。
import './browser-use-bridge.js';

// 【補足】次の行は ESLint 向けの宣言で、ブラウザ／拡張機能環境のグローバル変数を未定義エラーにしないためのもの（global 宣言 = 「これらは既に存在する変数」）。
/* global WebSocket, console, setTimeout, chrome, TextEncoder, btoa */

const LOG_PREFIX = '[ServiceWorker]';

// Bearer-over-WS subprotocol. A token-gated daemon reads the bearer from the
// `Sec-WebSocket-Protocol` subprotocol (the WS handshake can't carry an
// Authorization header). Kept in sync with WS_BEARER_SUBPROTOCOL_PREFIX in
// `packages/cli/src/serve/acp-http/index.ts` and the web-shell encoder; the
// daemon completes the handshake by selecting the non-secret `qwen-ws` marker
// and never echoes the token.
// 日本語
// WebSocket 上で Bearer トークンを運ぶためのサブプロトコル。WS ハンドシェイクでは Authorization
// ヘッダーを付けられないため、トークン必須のデーモンは `Sec-WebSocket-Protocol` サブプロトコルから
// Bearer を読む。`packages/cli/src/serve/acp-http/index.ts` の WS_BEARER_SUBPROTOCOL_PREFIX と
// web-shell 側のエンコーダと同期を保つこと。デーモンは秘密でない `qwen-ws` マーカーを選択して
// ハンドシェイクを完了し、トークンをエコーバックすることはない。
const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';
const WS_AUTH_SUBPROTOCOL = 'qwen-ws';

/** Encode a bearer token as a `qwen-bearer.<base64url(token)>` WS subprotocol. （Bearer トークンを `qwen-bearer.<base64url(token)>` 形式の WS サブプロトコル文字列にエンコードする） */
// 【補足】btoa() は Latin-1 文字列しか受け付けないため、まず TextEncoder で UTF-8 バイト列にし、
// 1 バイト 1 文字の文字列に変換してから Base64 化する。その後 `+`→`-`、`/`→`_`、末尾 `=` 削除で
// base64url 形式にする（サブプロトコル名に使えない文字を避けるため）。
function bearerSubprotocol(token: string): string {
  const bytes = new TextEncoder().encode(token);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${WS_BEARER_SUBPROTOCOL_PREFIX}${b64}`;
}

/** Correlation id for the ACP `initialize` sent right after the socket opens. （ソケット接続直後に送る ACP `initialize` の JSON-RPC 相関 ID） */
const ACP_INIT_ID = 'browser-tools-acp-init';

/**
 * `clientInfo.name` this extension sends so the daemon routes the reverse CDP
 * bridge to it. Must equal `CDP_BRIDGE_CLIENT_NAME` in
 * `packages/cli/src/serve/acp-http/index.ts` (separate packages, no shared
 * module).
 *
 * 日本語
 * デーモンが逆方向の CDP ブリッジをこの拡張機能へルーティングできるよう、拡張機能が送る
 * `clientInfo.name`。`packages/cli/src/serve/acp-http/index.ts` の `CDP_BRIDGE_CLIENT_NAME` と
 * 一致させること（別パッケージなので共有モジュールはない）。
 */
const CDP_BRIDGE_CLIENT_NAME = 'qwen-cdp-bridge';

// A short healthy period proves the old outage is over. Keep it well below the
// five-minute persisted ceiling so a later drop starts with a fresh ladder.
// 日本語
// 短時間でも健全に接続できていれば、以前の障害は終わったとみなせる。永続化された 5 分の上限より
// 十分短くしておき、後の切断が新しい段階（ladder）から始まるようにする。
const CONNECTION_STABLE_MS = 30_000;

// 【補足】モジュールレベルの状態。サービスワーカーが停止すると全て失われる（だからバックオフは永続化している）。
// socket: 現在アクティブな WebSocket（古いソケットのイベントは `socket !== ws` で無視する）。
// started: start() が成功して再接続ループが有効になったか。
// reconnectTimer: 保留中の再接続タイマー（二重スケジュール防止）。
// ackedAt: initialize の成功応答を受けた時刻。接続の安定判定に使う。
let socket: WebSocket | null = null;
let started = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let ackedAt: number | null = null;
// Base URL of the in-flight/last attempt, so the failure paths know which
// config's ladder to bump.
// 進行中／直近の接続試行のベース URL。失敗時の処理がどの設定の段階を進めるべきか判断するために使う。
let attemptBaseUrl = '';

/** Translate the daemon's HTTP base URL into the `/acp` WebSocket URL. （デーモンの HTTP ベース URL を `/acp` の WebSocket URL に変換する。例: http://127.0.0.1:4170 → ws://127.0.0.1:4170/acp、https → wss） */
function toWebSocketUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const wsBase = trimmed.replace(/^http/i, 'ws');
  return `${wsBase}/acp`;
}

/** Send any JSON message if the socket is open; swallow failures (close handles it). （ソケットが OPEN なら任意の JSON メッセージを送る。失敗は握りつぶす（後始末は close 処理が行う）） */
function sendRaw(ws: WebSocket, message: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) {
    console.warn(LOG_PREFIX, 'sendRaw: socket not OPEN, dropping frame');
    return;
  }
  try {
    ws.send(JSON.stringify(message));
  } catch (error) {
    console.warn(LOG_PREFIX, 'Failed to send:', error);
  }
}

/** Parse and route an inbound WS frame. （受信した WS フレームを解析して振り分ける） */
// 【補足】`ws` 引数で「どのソケットからのメッセージか」を受け取り、既に置き換えられた古いソケットの
// メッセージは先頭の `socket !== ws` で捨てる。
function onWsMessage(ws: WebSocket, data: unknown): void {
  if (socket !== ws) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(String(data)) as Record<string, unknown>;
  } catch {
    return; // ignore non-JSON / unrelated frames （JSON でない／無関係なフレームは無視）
  }
  if (!msg || typeof msg !== 'object') return;

  // ACP `initialize` ack. Nothing to register afterwards; the daemon already
  // bound this connection as the CDP bridge.
  // ACP `initialize` の応答。応答後に登録すべきものはない（デーモンはすでにこの接続を CDP ブリッジとして紐づけている）。
  if (msg['id'] === ACP_INIT_ID && ('result' in msg || 'error' in msg)) {
    if (msg['error']) {
      // The daemon may have already registered this connection as the CDP
      // bridge (by clientInfo.name), so a failed init leaves it holding a bridge
      // the extension considers dead. Close the socket; onclose tears the bridge
      // down and reconnects rather than stranding it open.
      // 日本語
      // デーモンは（clientInfo.name により）すでにこの接続を CDP ブリッジとして登録している可能性があるので、
      // initialize が失敗すると、拡張機能側では死んでいるとみなすブリッジをデーモンが握ったままになる。
      // ソケットを閉じれば、onclose がブリッジを解体して再接続するので、開いたまま放置されない。
      console.warn(
        LOG_PREFIX,
        'ACP initialize failed; closing socket:',
        msg['error'],
      );
      ws.close();
    } else {
      // An ack alone does not prove a stable tunnel. Keep the ladder so an
      // immediate close still escalates. Only a connection that outlives the
      // stability window may reset it when the close eventually arrives.
      // 日本語
      // 応答が来ただけではトンネルが安定しているとは言えない。直後に切断されても段階が上がるよう
      // バックオフ段階は維持する。安定期間を超えて生き延びた接続だけが、最終的に切断されたときに
      // 段階をリセットできる（判定は scheduleReconnect() 内）。
      ackedAt = Date.now();
      console.log(LOG_PREFIX, 'ACP initialized; CDP tunnel ready');
    }
    return;
  }

  // CDP-tunnel frames: route to the bridge, which drives the tab via
  // chrome.debugger and pushes results/events back over the active socket.
  // CDP トンネルのフレーム: ブリッジに渡す。ブリッジは chrome.debugger でタブを操作し、
  // 結果やイベントをアクティブなソケット経由で送り返す。
  if (isCdpBridgeFrame(msg['type'])) {
    handleCdpFrame(msg as { type?: unknown }, (frame) => sendRaw(ws, frame));
    return;
  }
  // Other frame types (chat/session traffic) aren't ours; ignore.
  // その他のフレーム種別（チャット／セッションのトラフィック）は担当外なので無視する。
}

/**
 * Schedule a reconnect with capped exponential backoff. The delay ladder is
 * persisted (see reconnect-backoff.ts): an MV3 worker rarely lives long
 * enough for its own timer, so the keepalive alarm consults the same state.
 *
 * 日本語
 * 上限付き指数バックオフで再接続をスケジュールする。待ち時間の段階は永続化される
 * （reconnect-backoff.ts 参照）。MV3 のワーカーは自分のタイマーが発火するまで生きていることが
 * まれなので、キープアライブのアラームも同じ状態を参照する。
 *
 * 【補足】`void (async () => { ... })()` は即時実行の非同期関数で、戻り値の Promise を
 * 意図的に待たない（void で「放置」を明示し lint 警告を避ける）。await の後で started/reconnectTimer
 * を再確認しているのは、待っている間に別経路で状態が変わる可能性があるため。
 */
function scheduleReconnect(): void {
  if (!started || reconnectTimer) return;
  const resetAfterStableConnection =
    ackedAt !== null && Date.now() - ackedAt >= CONNECTION_STABLE_MS;
  ackedAt = null;
  void (async () => {
    const delay = resetAfterStableConnection
      ? await recordFailure(attemptBaseUrl, { reset: true })
      : await recordFailure(attemptBaseUrl);
    if (!started || reconnectTimer) return;
    console.log(LOG_PREFIX, `Reconnecting in ${delay}ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
  })();
}

/** Open the WebSocket and wire up handlers. （WebSocket を開き、各イベントハンドラを設定する） */
async function connect(): Promise<void> {
  if (!started) return;
  // Skip when a socket is already OPEN *or* still CONNECTING — a rapid
  // reconnect (e.g. config change) must not orphan an in-flight handshake.
  // ソケットが OPEN の場合だけでなく CONNECTING の場合もスキップする。素早い再接続
  // （例: 設定変更）で、進行中のハンドシェイクを置き去りにしてはならない。
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  let url: string;
  let token: string | undefined;
  try {
    const config = await getDaemonConfig();
    url = toWebSocketUrl(config.baseUrl);
    token = config.token;
    attemptBaseUrl = config.baseUrl;
  } catch (error) {
    console.warn(LOG_PREFIX, 'Failed to read daemon config:', error);
    scheduleReconnect();
    return;
  }

  // The token rides in the WS subprotocol, never the URL, so the URL is safe to
  // log as-is.
  // トークンは URL ではなく WS サブプロトコルで運ぶので、URL はそのままログに出しても安全。
  console.log(LOG_PREFIX, 'Connecting to', url);
  let ws: WebSocket;
  try {
    // A token-gated daemon authenticates the handshake via the `qwen-bearer.*`
    // subprotocol (loopback daemons are auth-free → no subprotocol).
    // トークン必須のデーモンは `qwen-bearer.*` サブプロトコルでハンドシェイクを認証する
    // （ループバックのデーモンは認証不要 → サブプロトコルなし）。
    ws = token
      ? new WebSocket(url, [WS_AUTH_SUBPROTOCOL, bearerSubprotocol(token)])
      : new WebSocket(url);
  } catch (error) {
    console.warn(LOG_PREFIX, 'WebSocket construction failed:', error);
    scheduleReconnect();
    return;
  }
  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) {
      ws.close();
      return;
    }
    ackedAt = null;
    console.log(LOG_PREFIX, 'Connected; sending ACP initialize');
    sendRaw(ws, {
      jsonrpc: '2.0',
      id: ACP_INIT_ID,
      method: 'initialize',
      // `clientInfo.name` gates which /acp connection becomes the CDP bridge
      // (vs web UI / Zed clients sharing /acp); must match the daemon's gate.
      // `clientInfo.name` によって、どの /acp 接続が CDP ブリッジになるかが決まる
      // （/acp を共有する Web UI や Zed クライアントと区別する）。デーモン側の判定と一致させること。
      params: {
        clientInfo: { name: CDP_BRIDGE_CLIENT_NAME, version: '1.0.0' },
      },
    });
  };

  ws.onmessage = (event: MessageEvent) => onWsMessage(ws, event.data);

  ws.onerror = (event: Event) => {
    console.warn(LOG_PREFIX, 'WebSocket error', event);
  };

  ws.onclose = (event: CloseEvent) => {
    // Surface the daemon's close code/reason (e.g. 1011 "No browser extension
    // connected to the CDP tunnel") so failure modes aren't indistinguishable.
    // デーモンの close コード／理由（例: 1011 "No browser extension connected to the CDP tunnel"）を
    // 表示し、失敗の種類を見分けられるようにする。
    console.log(
      LOG_PREFIX,
      `Disconnected (code=${event.code}${
        event.reason ? `, reason="${event.reason}"` : ''
      })`,
    );
    // Only the *active* socket's close tears down the bridge. If the daemon
    // force-closed a stale socket after the extension already opened a new one,
    // that stale close must NOT detach the new connection's debugger — doing so
    // would yank the debugger banner and break the live `/cdp` client.
    // 日本語
    // ブリッジを解体するのは「アクティブな」ソケットの close だけ。拡張機能が新しいソケットを開いた後で
    // デーモンが古いソケットを強制的に閉じた場合、その古い close で新しい接続のデバッガを外しては
    // ならない。そうするとデバッガのバナーが消え、動作中の `/cdp` クライアントが壊れてしまう。
    if (socket !== ws) return;
    socket = null;
    shutdownCdpBridge();
    scheduleReconnect();
  };
}

/**
 * Start the daemon CDP client: probe `/health` to avoid spamming reconnects
 * when no daemon is up, then open the `/acp` WebSocket (which owns its own
 * reconnect loop once started). Idempotent.
 *
 * 日本語
 * デーモン CDP クライアントを開始する。デーモンが起動していないときに再接続を連打しないよう
 * まず `/health` を確認し、その後 `/acp` WebSocket を開く（一度開始すれば WebSocket 側が独自の
 * 再接続ループを持つ）。冪等（何度呼んでも結果は同じ）。
 *
 * 【補足】呼び出し元: このファイル末尾のトップレベル `void start()`（ワーカー起動のたびに実行）と
 * キープアライブアラームのリスナー。到達不能なら started は false のままで、次のアラームで再試行される。
 */
async function start(): Promise<void> {
  if (started) return;
  let config;
  try {
    config = await getDaemonConfig();
  } catch (error) {
    console.warn(LOG_PREFIX, 'Failed to read daemon config:', error);
    return;
  }
  // A fresh worker inherits whatever ladder the last one left behind; without
  // this gate every keepalive tick retried immediately (#13966).
  // 新しいワーカーは前のワーカーが残したバックオフ段階を引き継ぐ。このゲートがないと、
  // キープアライブのたびに即座に再試行していた（#13966）。
  if (await isBackingOff(config.baseUrl)) {
    console.log(LOG_PREFIX, 'Reconnect backoff in effect; staying idle');
    return;
  }
  try {
    const health = await checkDaemonHealth(config);
    if (!health.reachable) {
      console.log(
        LOG_PREFIX,
        'Daemon not reachable; CDP client idle:',
        health.error,
      );
      return;
    }
    console.log(LOG_PREFIX, 'Daemon reachable; starting CDP client');
  } catch (error) {
    console.warn(LOG_PREFIX, 'Daemon health probe failed:', error);
    return;
  }
  started = true;
  void connect();
}

/**
 * MV3 keepalive. The service worker idles out after ~30s, silently dropping the
 * CDP tunnel; `chrome.alarms` is one of the few things that wakes a terminated
 * worker, and each wake re-runs this file's top level so `start()` re-opens the
 * tunnel.
 *
 * 日本語
 * MV3 のキープアライブ。サービスワーカーは約 30 秒でアイドル停止し、CDP トンネルが黙って切れる。
 * `chrome.alarms` は停止済みワーカーを起こせる数少ない手段のひとつで、起こされるたびにこのファイルの
 * トップレベルが再実行されるので `start()` がトンネルを開き直す。
 */
const KEEPALIVE_ALARM = 'cdp-tunnel-keepalive';
// ponytail: 0.5min is the release-build floor; on a cold idle the reconnect can
// lag up to one tick (~30s). Tighten only if that gap proves visible in use.
// 日本語
// 0.5 分はリリースビルドで許される最小間隔。コールドなアイドル状態からの再接続は最大 1 周期
// （約 30 秒）遅れうる。実使用でその遅れが目立つと分かった場合のみ短縮を検討する。
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (socket && socket.readyState === WebSocket.OPEN) return;
  void (async () => {
    // The alarm fires every 30s regardless of where the backoff ladder sits;
    // skip the wake-up connect while a persisted backoff is still pending.
    // アラームはバックオフ段階に関係なく 30 秒ごとに発火する。永続化されたバックオフが
    // まだ有効な間は、起床時の接続をスキップする。
    try {
      const config = await getDaemonConfig();
      if (await isBackingOff(config.baseUrl)) return;
    } catch {
      // Config unreadable; fall through and let connect() deal with it.
      // 設定が読めない場合はそのまま進み、connect() に対処を任せる。
    }
    // Reconnect: a fresh worker has started===false (top-level start() also
    // runs); a still-alive worker whose socket dropped has started===true.
    // 再接続: 新しいワーカーでは started===false（トップレベルの start() も走る）。
    // ソケットだけ切れてまだ生きているワーカーでは started===true。
    if (started) void connect();
    else void start();
  })();
});

// No UI of its own: clicking the toolbar icon opens the side panel, which hosts
// the daemon web UI in an iframe (see sidepanel.html).
// 拡張機能自身の UI は持たない。ツールバーアイコンをクリックするとサイドパネルが開き、
// そこで iframe 内にデーモンの Web UI を表示する（sidepanel.html を参照）。
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) =>
    console.warn(LOG_PREFIX, 'Failed to set side panel behavior:', error),
  );

// 【補足】ワーカー起動時（インストール時、ブラウザ起動時、アラームでの起床時）に毎回実行される。
void start();

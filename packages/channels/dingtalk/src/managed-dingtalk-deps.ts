/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド DingTalk アダプター（managed-dingtalk-adapter.ts）の
// 「本番用の依存（deps）」を組み立てる。アダプター本体は外部 I/O をすべて関数で受け取る設計なので、
// ここで実際の通信処理を提供する:
// - createStreamClient: dingtalk-stream-sdk-nodejs の DWClient を包み、エンドポイント探索・再接続・
//   ハートビート・ログ抑制を独自に制御する（SDK の既定動作にある不具合や情報漏えいを回避するため）。
// - sendWebhook: sessionWebhook へのテキスト送信（URL 検証・分割送信・結果の分類）。
// - sendCardSegment: インタラクティブカードの作成／更新（interactive-card-client.ts を strict モードで使用）。
// - lock: proper-lockfile による状態ディレクトリのプロセス間ロック。
// 呼び出し元: packages/cli/src/commands/channel/managed-dingtalk.ts の createManagedDingtalkDeps(proxy, credentials)。
import { DWClient, TOPIC_ROBOT, EventAck } from 'dingtalk-stream-sdk-nodejs';
import type { DWClientDownStream } from 'dingtalk-stream-sdk-nodejs';
import type {
  ManagedDingtalkAdapterDeps,
  DingtalkSettings,
  ManagedDingtalkStreamClient,
  DingtalkWebhookFailure,
} from './managed-dingtalk-adapter.js';
import { withConsoleLogSuppressedSync } from './connect-logging.js';
import { splitChunks } from './markdown.js';
import {
  DingtalkInteractiveCardClient,
  DingtalkCardRequestError,
  isRetryableDingtalkCardError,
  isRetryableDingtalkStatus,
} from './interactive-card-client.js';
import {
  PERMANENT_TOKEN_ERROR_CODES,
  ROBOT_MESSAGE_HOSTS,
  TOKEN_API,
} from './DingtalkAdapter.js';

// 【補足】Webhook 1 チャンクあたりのタイムアウトと、切断後の再接続間隔（ミリ秒）。
const WEBHOOK_TIMEOUT_MS = 30_000;
const RECONNECT_RETRY_MS = 5_000;
// The SDK's connect() resolves when the WebSocket is *constructed*, not when it
// opens. One clock covers the whole attempt — discovery and the wss: upgrade
// together — so a blocked handshake becomes a rejection, not a deaf start.
// Discovery's abort shares this horizon rather than taking a shorter one: a
// shorter bound would narrow the allowance discovery already had, and a
// slow-but-succeeding tenant would start failing every attempt.
// SDK の connect() は WebSocket を「構築」した時点で resolve し、接続が開いた時点ではない。1 つの
// 時計で試行全体 — エンドポイント探索と wss: へのアップグレードの両方 — をカバーするので、
// ハンドシェイクが詰まると、何も受信しない起動ではなく reject になる。探索の中断もより短い期限を
// 取らずにこの期限を共有する: 短くすると探索がこれまで持っていた猶予が狭まり、遅いが成功する
// テナントが毎回失敗し始めてしまう。
const CONNECT_TIMEOUT_MS = 20_000;
// The discovery contract, pinned against dingtalk-stream-sdk-nodejs 2.0.4
// dist/client.mjs getEndpoint(); a bump that changes it must change these.
// エンドポイント探索の仕様。dingtalk-stream-sdk-nodejs 2.0.4 の dist/client.mjs getEndpoint() に
// 合わせて固定している。SDK の更新でこれが変わったら、これらの値も変えなければならない。
const TOKEN_URL = 'https://oapi.dingtalk.com/gettoken';
const GATEWAY_URL = 'https://api.dingtalk.com/v1.0/gateway/connections/open';
const SOCKET_OPEN = 1; // ws.WebSocket.OPEN （WebSocket の「接続済み」状態を表す値）
// Provider verdicts a retry can heal: system busy (-1), throttled (88), and the
// send-rate limits (410100 / 130101). Classifying these definitive would settle
// a rate-limited chunk's whole delivery rejected and never send the rest.
// 再試行で回復しうるプロバイダーの判定: システムビジー（-1）、スロットリング（88）、送信レート制限
// （410100 / 130101）。これらを確定的と分類すると、レート制限を受けたチャンクの配信全体が rejected で
// 確定し、残りが二度と送られなくなる。
const TRANSIENT_ERRCODES = new Set([-1, 88, 410100, 130101]);

// One proxy dispatcher per call, destroyed afterwards, shared by endpoint
// discovery and the webhook send so both egress the same way. In the bundled
// CLI a dynamic import of the CJS undici package is default-only, so a named
// destructure would bind undefined and throw before the first request; read
// the constructor off the default namespace. The Legacy sender uses this shape
// too.
//
// 日本語
// 呼び出しごとにプロキシ用ディスパッチャー（dispatcher）を 1 つ作り、終わったら破棄する。エンドポイント
// 探索と Webhook 送信の両方で共有し、同じ経路で外部へ出るようにする。バンドルされた CLI では、CJS の
// undici パッケージを動的 import すると default しか得られないため、名前付きの分割代入だと undefined が
// 束縛され最初のリクエストの前に例外になる。そのためコンストラクタは default 名前空間から読む。
// Legacy の送信処理も同じ形を使っている。
// 【補足】`<T>` はジェネリクス（Java と同様）。fn の戻り値の型をそのまま返す。
// `import('undici').Dispatcher` は型の位置で使う動的 import 型（実行時に読み込みは発生しない）。
async function withProxyDispatcher<T>(
  proxy: string | undefined,
  fn: (dispatcher: import('undici').Dispatcher | undefined) => Promise<T>,
): Promise<T> {
  let dispatcher: import('undici').Dispatcher | undefined;
  try {
    if (proxy) {
      const { default: undici } = await import('undici');
      dispatcher = new undici.EnvHttpProxyAgent({
        httpProxy: proxy,
        httpsProxy: proxy,
      });
    }
    return await fn(dispatcher);
  } finally {
    await dispatcher?.destroy().catch(() => undefined);
  }
}

// Bounded, abortable and silent endpoint discovery. Every failure message is a
// static string: the token URL carries the appsecret and the gateway response
// carries the connect ticket, so neither the payload nor the transport error
// may be echoed.
//
// 日本語
// 時間制限付き・中断可能・ログを出さないエンドポイント探索。失敗メッセージはすべて固定文字列にする:
// トークン URL は appsecret を、ゲートウェイの応答は接続チケットを含むので、ペイロードも通信エラーも
// そのまま出力してはならない。
// 【補足】手順: 1. gettoken でアクセストークンを取得 → 2. ゲートウェイ API に購読（subscriptions）を
// 送って WebSocket の endpoint と ticket を得る。
async function discoverEndpoint(
  config: {
    clientId: string;
    clientSecret: string;
    ua?: string;
    subscriptions: Array<{ type: string; topic: string }>;
  },
  signal: AbortSignal,
  proxy?: string,
): Promise<{ accessToken: string; endpoint: string; ticket: string }> {
  const tokenUrl =
    `${TOKEN_URL}?appkey=${encodeURIComponent(config.clientId)}` +
    `&appsecret=${encodeURIComponent(config.clientSecret)}`;
  // Route discovery through the same resolved proxy the webhook send uses.
  // Relying on the ambient global dispatcher instead would make egress depend
  // on who installed it: the CLI installs one, a daemon worker may not, and
  // the SDK's axios ignored it entirely — so the same setting would mean
  // different egress per path.
  // 探索も Webhook 送信と同じ解決済みプロキシ経由にする。代わりに環境のグローバル dispatcher に
  // 頼ると、外向き通信の経路が「誰がそれを設定したか」に左右される: CLI は設定するが daemon の
  // ワーカーはしないかもしれず、SDK の axios はそもそも無視していた — 同じ設定が経路ごとに異なる
  // 通信経路を意味してしまう。
  return withProxyDispatcher(proxy, async (dispatcher) => {
    const via = dispatcher ? { dispatcher } : {};
    // No redirect following on either leg: the token URL carries the appsecret
    // and the gateway request carries the access token, so a redirect would
    // hand that credential to another host. Same guard the webhook send applies.
    // どちらの段でもリダイレクトに従わない: トークン URL は appsecret を、ゲートウェイへのリクエストは
    // アクセストークンを運ぶので、リダイレクトされるとその資格情報を別のホストに渡してしまう。
    // Webhook 送信と同じ防御。
    const tokenResponse = await fetch(tokenUrl, {
      signal,
      redirect: 'error',
      ...via,
    });
    if (!tokenResponse.ok) {
      throw new Error(
        'DingTalk endpoint discovery failed: token request refused.',
      );
    }
    const token = (await tokenResponse.json()) as { access_token?: string };
    if (!token?.access_token) {
      throw new Error('DingTalk endpoint discovery failed: no access token.');
    }
    const gatewayResponse = await fetch(GATEWAY_URL, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'access-token': token.access_token,
      },
      body: JSON.stringify({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        ua: config.ua,
        subscriptions: config.subscriptions,
      }),
      redirect: 'error',
      ...via,
    });
    if (!gatewayResponse.ok) {
      throw new Error(
        'DingTalk endpoint discovery failed: gateway request refused.',
      );
    }
    const gateway = (await gatewayResponse.json()) as {
      endpoint?: string;
      ticket?: string;
    };
    if (!gateway?.endpoint || !gateway?.ticket) {
      throw new Error(
        'DingTalk endpoint discovery failed: no endpoint or ticket.',
      );
    }
    return {
      accessToken: token.access_token,
      endpoint: gateway.endpoint,
      ticket: gateway.ticket,
    };
  });
}

// 【補足】DingTalk Stream（WebSocket で受信イベントを受け取る仕組み）のクライアントを作る。
// SDK の非公開内部（internals）を書き換えて以下を実現している:
// - 独自のエンドポイント探索（上の discoverEndpoint）への差し替え
// - SDK の自動再接続を無効化し、ここで再接続を一元管理（タイマー 1 本・同時 1 試行）
// - 受信フレームのログ出力抑制と例外の握りつぶし（プロセスのクラッシュ防止）
// - 'open' イベントまで待つことで「本当に受信できる」状態を起動成功の条件にする
// 【補足】`as unknown as {...}` は型を強制的に変換する二段キャスト。SDK の型定義に無い内部プロパティへ
// アクセスするための手段で、SDK の版が変わると壊れうる。
function createStreamClient(
  settings: DingtalkSettings,
  onMessage: (messageId: string, data: string) => boolean,
  proxy?: string,
): ManagedDingtalkStreamClient {
  const client = new DWClient({
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    keepAlive: true,
  });
  const internals = client as unknown as {
    debug: boolean;
    onDownStream: (data: unknown) => void;
    connect: () => Promise<void>;
    getEndpoint: () => Promise<unknown>;
    dw_url: string;
    heartbeatIntervallId?: ReturnType<typeof setInterval>;
    socket?: {
      readyState: number;
      on: (event: string, cb: (...args: unknown[]) => void) => void;
      off: (event: string, cb: (...args: unknown[]) => void) => void;
    };
  };
  internals.debug = false;
  // The SDK arms its own reconnect from every socket's close event without
  // reading its `reconnecting` flag, so each drop adds a chain that compounds
  // on the next close. Reconnect is centralized below instead (#17173 R11).
  // Assigned on the instance because the constructor's options type omits the
  // field, while the config it exposes carries it.
  // SDK はすべてのソケットの close イベントで、自身の `reconnecting` フラグを見ずに再接続を仕掛けるので、
  // 切断のたびに再接続の連鎖が 1 本増え、次の close で雪だるま式に増える。代わりに再接続は下で一元管理
  // する（#17173 R11）。コンストラクタのオプション型にはこのフィールドが無いが、公開されている config には
  // あるので、インスタンスに直接代入している。
  client.config.autoReconnect = false;
  // Replace the SDK's endpoint discovery with the bounded, silent one above.
  // Its own getEndpoint() logs the resolved config and the gateway response and
  // never times out, so wrapping it in a console suppression muted the whole
  // process for as long as it stayed pending — past the attempt budget, which
  // rejects the attempt without settling that promise (#17173 R11).
  // SDK のエンドポイント探索を、上の時間制限付き・無出力の実装に差し替える。SDK 自身の getEndpoint() は
  // 解決した設定とゲートウェイの応答をログに出し、しかもタイムアウトしないので、コンソール抑制で包むと
  // 保留中の間ずっとプロセス全体が無音になっていた — 試行の期限を過ぎても、その Promise を確定させずに
  // 試行だけが reject されるため（#17173 R11）。
  internals.getEndpoint = async () => {
    const discovered = await discoverEndpoint(
      client.config,
      AbortSignal.timeout(CONNECT_TIMEOUT_MS),
      proxy,
    );
    client.config.access_token = discovered.accessToken;
    // The SDK stores the whole gateway object here even though its published
    // type says string; nothing reads it back, so store the endpoint itself.
    // SDK は公開型が string なのにここへゲートウェイのオブジェクト全体を格納している。読み戻す箇所は
    // 無いので、endpoint そのものを格納する。
    client.config.endpoint = discovered.endpoint;
    internals.dw_url = `${discovered.endpoint}?ticket=${discovered.ticket}`;
    return client;
  };
  // The SDK creates a heartbeat interval on every socket open but never
  // clears it on close, and the next open overwrites the only stored handle —
  // the old interval keeps pinging the replacement socket. Retire it on close,
  // before the wrapper's reconnect opens the next one (#17173 R5).
  // SDK はソケットが開くたびにハートビートの interval を作るが close 時に解除せず、次の open が唯一保存
  // されたハンドルを上書きする — 古い interval は置き換え後のソケットに ping を送り続ける。ラッパーの
  // 再接続が次のソケットを開く前に、close 時にそれを止める（#17173 R5）。
  const retireHeartbeat = () => {
    if (internals.heartbeatIntervallId !== undefined) {
      clearInterval(internals.heartbeatIntervallId);
      internals.heartbeatIntervallId = undefined;
    }
  };
  client.registerCallbackListener(TOPIC_ROBOT, (msg: DWClientDownStream) => {
    // A frame without a routing messageId cannot be acked or admitted; drop it
    // instead of letting client.send throw through the socket handler.
    // ルーティング用の messageId が無いフレームは ACK も受付もできない。client.send がソケットの
    // ハンドラーを突き抜けて例外を投げないよう、ここで破棄する。
    const messageId = msg?.headers?.messageId;
    if (!messageId) return;
    // Acceptance is the commit point: queue first, then ack SUCCESS only if the
    // frame was queued. An overflow leaves it unacked (LATER) so the provider
    // redelivers it rather than it being acked and silently dropped.
    // 受け付けがコミットポイント: まずキューに入れ（＝アダプターが永続化し）、入った場合だけ SUCCESS で
    // ACK する。溢れた場合は ACK せず（LATER）、ACK した上で黙って捨てるのではなくプロバイダーに再配信させる。
    const queued = onMessage(messageId, msg.data);
    client.send(messageId, {
      status: queued ? EventAck.SUCCESS : EventAck.LATER,
      message: queued ? 'ok' : 'busy',
    });
  });
  // The SDK's onDownStream console.log()s every raw frame (user text, sender id,
  // the sessionWebhook capability) and its dispatch JSON.parses + reads routing
  // headers with no error boundary. Wrap it so frames are routed without being
  // logged, and a malformed frame is logged and swallowed instead of throwing
  // through the socket handler — that would exit the process and crash-loop on
  // the unacked redelivery.
  // SDK の onDownStream はすべての生フレーム（ユーザーの本文、送信者 ID、sessionWebhook という権限）を
  // console.log() し、その振り分け処理はエラー境界なしで JSON.parse とルーティングヘッダーの読み取りを
  // 行う。ラップして、フレームはログに出さずに振り分け、壊れたフレームは例外としてソケットのハンドラーを
  // 突き抜けさせず、ログに出して握りつぶす — 突き抜けるとプロセスが終了し、ACK されていないフレームの
  // 再配信でクラッシュを繰り返してしまう。
  const sdkOnDownStream = internals.onDownStream.bind(client);
  internals.onDownStream = (data: unknown) => {
    try {
      withConsoleLogSuppressedSync(() => sdkOnDownStream(data));
    } catch (error) {
      process.stderr.write(
        `Managed DingTalk downstream frame ignored: ${String(error)}\n`,
      );
    }
  };
  // Reconnect is owned here, not by the SDK: a drop and a failed attempt both
  // funnel into one pending timer, and only one attempt runs at a time. The
  // adapter's FIRST connect must surface its failure (a bad credential creates
  // no socket, so swallowing it would report a healthy start that is
  // permanently deaf); a later failure re-arms, because a getEndpoint() failure
  // creates no socket and therefore no close event to re-arm from.
  // 再接続は SDK ではなくここが管理する: 切断も失敗した試行も、1 本の保留タイマーに集約され、同時に
  // 走る試行は 1 つだけ。アダプターの「最初」の接続はその失敗を表面化させなければならない（不正な資格
  // 情報ではソケットが作られないので、握りつぶすと永久に何も受信しないのに正常起動と報告してしまう）。
  // 2 回目以降の失敗は再設定する。getEndpoint() の失敗ではソケットが作られず、再設定のきっかけになる
  // close イベントも発生しないためである。
  let stopped = false;
  let everConnected = false;
  let loggedReconnectFailure = false;
  let pending: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const scheduleReconnect = () => {
    // Before the first successful connect a failure must surface to the
    // operator, not turn into a silent retry loop.
    // 最初の接続に成功するまでは、失敗は運用者に伝えるべきであり、無言の再試行ループにしてはならない。
    if (stopped || !everConnected || retry !== undefined) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (stopped) return;
      // An attempt still running owns the socket; try again later rather than
      // dropping this reconnect on the floor.
      // まだ走っている試行がソケットを所有している。この再接続を捨てずに、後でもう一度試す。
      if (pending !== undefined) {
        scheduleReconnect();
        return;
      }
      void guardedConnect();
    }, RECONNECT_RETRY_MS);
  };
  const sdkConnect = internals.connect.bind(client);
  // The SDK resolves connect() once the WebSocket is constructed; only the
  // 'open' event means the stream can actually receive frames. Wait for it,
  // rejecting on an error/close before open, so a blocked wss: upgrade cannot
  // report a healthy start.
  // SDK は WebSocket を構築した時点で connect() を resolve する。ストリームが実際にフレームを受け取れる
  // のは 'open' イベントの後だけ。それを待ち、open 前の error/close では reject することで、wss: への
  // アップグレードが詰まっているのに正常起動と報告することを防ぐ。
  const waitForSocketOpen = (): Promise<void> => {
    const socket = internals.socket;
    if (!socket) {
      return Promise.reject(new Error('DingTalk stream created no socket.'));
    }
    if (socket.readyState === SOCKET_OPEN) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const fail = () => {
        cleanup();
        reject(new Error('DingTalk stream failed before the socket opened.'));
      };
      const cleanup = () => {
        socket.off('open', onOpen);
        socket.off('error', fail);
        socket.off('close', fail);
      };
      socket.on('open', onOpen);
      socket.on('error', fail);
      socket.on('close', fail);
    });
  };
  // Bound the whole attempt so a hung discovery or handshake becomes a
  // rejection instead of a pending promise. Discovery's abort shares this
  // horizon and additionally cancels the request the attempt abandons.
  // 試行全体に時間制限を付け、探索やハンドシェイクが止まっても保留中の Promise のままにせず reject に
  // する。探索の中断はこの期限を共有し、さらに試行が放棄したリクエストも取り消す。
  const attempt = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        // Close whatever the attempt has opened so far; if getEndpoint is still
        // in flight the success branch below closes the socket it opens late.
        // ここまでに開いたものを閉じる。getEndpoint がまだ実行中なら、遅れて開いたソケットは下の
        // 成功分岐が閉じる。
        client.disconnect();
        reject(new Error('DingTalk stream connect timed out.'));
      }, CONNECT_TIMEOUT_MS);
      sdkConnect()
        .then(() => {
          // Each attempt constructs a fresh socket; arm the heartbeat retire
          // and the reconnect on its close, so a drop of a healthy socket is
          // recovered too now that the SDK no longer reconnects itself.
          // 試行ごとに新しいソケットが作られる。その close にハートビート停止と再接続を仕掛け、SDK が
          // もう自分では再接続しない今、健全なソケットが切れた場合も回復できるようにする。
          internals.socket?.on('close', retireHeartbeat);
          internals.socket?.on('close', scheduleReconnect);
          return waitForSocketOpen();
        })
        .then(
          () => {
            clearTimeout(timer);
            if (timedOut) {
              // The abandoned attempt opened a socket after the timeout; close
              // it so no zombie keeps the heartbeat armed.
              // 放棄した試行がタイムアウト後にソケットを開いた。ハートビートを動かし続けるゾンビが
              // 残らないよう閉じる。
              client.disconnect();
              return;
            }
            resolve();
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
    });
  const guardedConnect = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    // A concurrent caller joins the running attempt and settles with its real
    // outcome. Resolving early would report a healthy start while the only
    // socket is still opening — and the attempt it joined may yet fail.
    // 同時に呼んだ側は実行中の試行に合流し、その実際の結果で確定する。早めに resolve すると、唯一の
    // ソケットがまだ開いている途中なのに正常起動と報告してしまう — しかも合流した試行は失敗するかもしれない。
    if (pending !== undefined) return pending;
    pending = attempt().then(
      (result) => {
        pending = undefined;
        everConnected = true;
        loggedReconnectFailure = false;
        // A stale retry armed by an earlier failure must not fire after the
        // stream is connected and open a second socket.
        // 以前の失敗で仕掛けた古い再試行が、接続後に発火して 2 本目のソケットを開いてはならない。
        if (retry !== undefined) {
          clearTimeout(retry);
          retry = undefined;
        }
        // A disconnect may have landed while this attempt was in flight; the
        // attempt then opened a fresh socket and armed the SDK heartbeat. Close
        // it so the process can exit and no zombie keeps acking LATER.
        // この試行の実行中に disconnect が来ていたかもしれない。その場合、試行は新しいソケットを開き SDK の
        // ハートビートを動かしている。プロセスが終了でき、LATER を ACK し続けるゾンビが残らないよう閉じる。
        if (stopped) client.disconnect();
        return result;
      },
      (error) => {
        pending = undefined;
        // The first failure must surface (it tells the operator the credential
        // or network is wrong), but never rethrow the SDK's error object: an
        // AxiosError serializes its config.url, which carries the gettoken
        // appsecret. Redact the payload, not the failure.
        // 最初の失敗は表面化させる（資格情報かネットワークが誤っていると運用者に伝える）が、SDK の
        // エラーオブジェクトを投げ直してはならない: AxiosError は config.url を直列化し、そこには gettoken の
        // appsecret が含まれる。失敗そのものではなく、ペイロードを伏せる。
        if (!everConnected) {
          void error;
          throw new Error(
            'DingTalk stream connect failed; check the clientId/clientSecret and network.',
          );
        }
        // Do not echo the error: it can carry the endpoint/ticket. Log only on
        // the transition — a permanently rejected app would otherwise re-emit
        // this line every retry interval and drown the log.
        // エラーを出力しない: endpoint/ticket を含みうる。ログは状態遷移のときだけ — 永久に拒否される
        // アプリだと、そうしないと再試行間隔ごとにこの行が出てログが埋もれる。
        void error;
        if (!loggedReconnectFailure) {
          loggedReconnectFailure = true;
          process.stderr.write(
            `Managed DingTalk stream reconnect failed; retrying in ${RECONNECT_RETRY_MS} ms.\n`,
          );
        }
        scheduleReconnect();
        return undefined;
      },
    );
    return pending;
  };
  return {
    connect: () => guardedConnect(),
    disconnect: () => {
      stopped = true;
      if (retry !== undefined) clearTimeout(retry);
      client.disconnect();
    },
  };
}

// 【補足】sessionWebhook へテキストを送る。手順:
// 1. URL を検証（https・既定ポート・DingTalk のホストのみ）。不正なら確定的失敗。
// 2. 長文は splitChunks で分割し、順番に postTextChunk で送る（チャンクごとに 30 秒の制限）。
// 3. 一部を送った後で確定的拒否が来たら「一部配信済み」なので unknown（definitive=false）に格下げする。
async function sendWebhook(
  webhook: string,
  text: string,
  proxy?: string,
): Promise<void> {
  // The sessionWebhook is a bearer capability URL taken from the inbound frame;
  // validate it before the first fetch (the same guard the Legacy path applies)
  // so a reply — assistant output and the URL's token included — is never sent
  // over cleartext or to a non-DingTalk host.
  // sessionWebhook は受信フレームから得た、持っているだけで使える権限 URL である。最初の fetch の前に
  // 検証し（Legacy 経路と同じ防御）、返信 — アシスタントの出力と URL 内のトークン — が平文で、あるいは
  // DingTalk 以外のホストへ送られることがないようにする。
  let url: URL;
  try {
    url = new URL(webhook);
  } catch {
    throw webhookFailure('DingTalk webhook URL is not a valid URL.', true);
  }
  if (
    url.protocol !== 'https:' ||
    url.port !== '' ||
    !ROBOT_MESSAGE_HOSTS.has(url.hostname)
  ) {
    throw webhookFailure('DingTalk webhook URL rejected.', true);
  }
  // In a proxy-only egress the reply must still leave: route this send through
  // the resolved proxy with a per-send dispatcher, destroyed afterwards so it
  // never leaks. Endpoint discovery uses the same helper; the SDK's internal
  // control-plane traffic is left untouched.
  // プロキシ経由でしか外へ出られない環境でも返信は届かなければならない: 送信ごとの dispatcher で解決済み
  // プロキシを通し、漏れないよう後で破棄する。エンドポイント探索も同じヘルパーを使う。SDK 内部の
  // 制御用通信には手を付けない。
  return withProxyDispatcher(proxy, async (dispatcher) => {
    // DingTalk caps one text message at DINGTALK_MAX_CHUNK_LENGTH units, while
    // a ledger segment can be larger; split and send the chunks in order. One
    // receipt still covers the whole ledger segment. Each chunk gets its own
    // budget, armed across that chunk's header AND body read: a shared budget
    // would let the earlier chunks spend it and abort a slow-but-progressing
    // send mid-batch, settling the tail unknown (#17173 R10).
    // DingTalk は 1 つのテキストメッセージを DINGTALK_MAX_CHUNK_LENGTH 単位までに制限しているが、台帳の
    // セグメントはそれより大きくなりうる。分割して順に送る。受領（receipt）は依然として台帳のセグメント全体で
    // 1 つ。各チャンクにはそれぞれ専用の時間枠を与え、そのチャンクのヘッダーとボディの読み取りの両方に
    // 適用する: 共有の時間枠だと前のチャンクが使い切り、遅いが進んでいる送信をバッチの途中で中断して、
    // 残りを unknown で確定させてしまう（#17173 R10）。
    let delivered = 0;
    for (const chunk of splitChunks(text)) {
      // No aggregate ceiling on purpose: each chunk is already capped at its
      // own 30s budget, so an aggregate cap could only refuse chunks that
      // answered inside that budget — a bound on healthy sends, not on an
      // unbounded tick. A send that outlives the claim lease is reconciled to
      // unknown, but a late receipt moves unknown → partial → delivered, so
      // the ledger converges while the tail keeps arriving. Refusing the tail
      // instead strands it at unknown for good; #17529 has the full trace.
      // 全体の上限は意図的に設けない: 各チャンクは既に 30 秒の時間枠で制限されているので、全体の上限は
      // その枠内で応答したチャンクを拒否することしかできない — 無制限な tick ではなく健全な送信を制限する
      // ことになる。claim のリース期間より長く続いた送信は unknown として照合されるが、遅れて届いた receipt は
      // unknown → partial → delivered と遷移させるので、残りが届き続ける間に台帳は収束する。代わりに残りを
      // 拒否すると、それは永久に unknown に取り残される。詳しい経緯は #17529。
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), WEBHOOK_TIMEOUT_MS);
      try {
        await postTextChunk(webhook, chunk, abort.signal, dispatcher);
        delivered += 1;
      } catch (error) {
        // A definitive refusal after a chunk was already delivered means the
        // segment is partially delivered, not never sent. Classify it unknown
        // (re-drivable by receipt replay) rather than rejected, so the ledger
        // does not record a half-delivered reply as never sent and the resend
        // path does not re-send the half the user already has.
        // 既に 1 チャンク配信した後の確定的拒否は、そのセグメントが「一度も送られていない」のではなく
        // 「一部配信済み」であることを意味する。rejected ではなく unknown（receipt の再報告で再処理可能）に
        // 分類し、台帳が半分届いた返信を未送信と記録したり、再送経路がユーザーが既に持っている半分を
        // 再送したりしないようにする。
        if (delivered > 0 && (error as DingtalkWebhookFailure).definitive) {
          (error as DingtalkWebhookFailure).definitive = false;
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }
  });
}

// 【補足】1 チャンクを POST し、結果を分類する。
// - 通信エラー・タイムアウト → unknown（相手側の状態が不明）
// - 4xx → 408/425/429 は一時的（unknown）、それ以外は確定的（rejected）
// - 5xx → unknown
// - 200 でもボディが読めない・errcode が無い → unknown。errcode≠0 は一時的コードなら unknown、それ以外は rejected。
async function postTextChunk(
  webhook: string,
  content: string,
  signal: AbortSignal,
  dispatcher?: import('undici').Dispatcher,
): Promise<void> {
  let response: Response;
  try {
    const init: RequestInit & { dispatcher?: import('undici').Dispatcher } = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content } }),
      signal,
      redirect: 'error',
    };
    if (dispatcher) init.dispatcher = dispatcher;
    response = await fetch(webhook, init);
  } catch (error) {
    // A timeout or a dropped connection leaves the provider's state unknown.
    // タイムアウトや接続断では、プロバイダー側の状態はわからない。
    throw webhookFailure(
      `DingTalk webhook send failed: ${String(error)}`,
      false,
    );
  }
  if (response.status >= 400 && response.status < 500) {
    // Retryable statuses (408/425/429) are transient, matching the package's
    // own classifier; the rest (expired/invalid webhook, banned) are definitive.
    // 再試行可能なステータス（408/425/429）は一時的なもので、このパッケージ自身の分類器と一致させる。
    // それ以外（期限切れ／無効な Webhook、利用停止）は確定的である。
    throw webhookFailure(
      `DingTalk webhook answered HTTP ${response.status}.`,
      !isRetryableDingtalkStatus(response.status),
    );
  }
  if (!response.ok) {
    throw webhookFailure(
      `DingTalk webhook send failed (HTTP ${response.status}).`,
      false,
    );
  }
  let body: { errcode?: number; errmsg?: string } | undefined;
  try {
    body = (await response.json()) as typeof body;
  } catch {
    if (signal.aborted) {
      throw webhookFailure('DingTalk webhook body read timed out.', false);
    }
    // HTTP 200 is not DingTalk's success verdict (non-zero errcode arrives with
    // 200 too); an unreadable body proves nothing, so the outcome is unknown.
    // HTTP 200 は DingTalk の成功判定ではない（0 以外の errcode も 200 で届く）。読めないボディは何も
    // 証明しないので、結果は不明とする。
    throw webhookFailure(
      'DingTalk webhook answered without a readable body; the send outcome is unknown.',
      false,
    );
  }
  if (!body || typeof body.errcode !== 'number') {
    throw webhookFailure(
      'DingTalk webhook answered without an errcode; the send outcome is unknown.',
      false,
    );
  }
  if (body.errcode !== 0) {
    // System-busy and send-throttle verdicts are transient: the outcome is
    // unknown, not a definitive refusal the ledger could never revise. A
    // rate-limited chunk must not settle the whole delivery rejected.
    // システムビジーや送信スロットリングの判定は一時的: 結果は不明であり、台帳が二度と修正できない
    // 確定的拒否ではない。レート制限を受けたチャンクで配信全体を rejected にしてはならない。
    if (TRANSIENT_ERRCODES.has(body.errcode)) {
      throw webhookFailure(
        `DingTalk webhook is busy (errcode ${body.errcode}); the send outcome is unknown.`,
        false,
      );
    }
    throw webhookFailure(
      `DingTalk webhook refused the send (errcode ${body.errcode}: ${String(body.errmsg)}).`,
      true,
    );
  }
}

// 【補足】Error に definitive フラグを付けた DingtalkWebhookFailure を作る小さなファクトリー。
function webhookFailure(
  message: string,
  definitive: boolean,
): DingtalkWebhookFailure {
  const failure = new Error(message) as DingtalkWebhookFailure;
  failure.definitive = definitive;
  return failure;
}

// H5e of #12827: the card transport. It reuses the Legacy interactive-card
// client (createAndDeliver / updateInstance) and the gettoken discipline, but
// is a separate managed implementation — the Legacy class is untouched.
// #12827 の H5e: カードの送信手段。Legacy のインタラクティブカードクライアント（createAndDeliver /
// updateInstance）と gettoken の扱い方を再利用するが、managed 用の別実装である — Legacy のクラスには
// 手を加えていない。
const CARD_TOKEN_TIMEOUT_MS = 15_000;

/** The robot app credential the card API's access token is exchanged from. （カード API 用アクセストークンの交換元となるロボットアプリの資格情報） */
export interface ManagedDingtalkCardCredentials {
  clientId: string;
  clientSecret: string;
}

// 【補足】Parameters<F>[0] は関数型 F の第 1 引数の型を取り出すユーティリティ型。NonNullable で
// 省略可能（undefined を含む）な sendCardSegment から undefined を除いている。
type CardSegmentInput = Parameters<
  NonNullable<ManagedDingtalkAdapterDeps['sendCardSegment']>
>[0];

/**
 * A fetch that routes through the resolved proxy when one is configured, with
 * a per-call dispatcher destroyed afterwards (the sendWebhook shape). The card
 * client takes a fetch option, so proxy-only egress reaches the card API and
 * the token endpoint without touching the Legacy client.
 *
 * 日本語
 * プロキシが設定されていればそれを経由する fetch。呼び出しごとの dispatcher を使い、後で破棄する
 * （sendWebhook と同じ形）。カードクライアントは fetch オプションを受け取るので、Legacy のクライアントに
 * 手を加えずに、プロキシ経由でしか出られない環境でもカード API とトークンのエンドポイントに届く。
 */
function createEgressFetch(proxy?: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    // Refuse redirects on both the direct and proxied paths: following one
    // would replay the card body and the access-token header to the redirect
    // target (deferred round-3). The webhook send already uses redirect:'error'.
    // 直接経路でもプロキシ経路でもリダイレクトを拒否する: 従うとカード本文とアクセストークンのヘッダーを
    // リダイレクト先へ再送してしまう（deferred round-3）。Webhook 送信は既に redirect:'error' を使っている。
    const guarded = { ...init, redirect: 'error' as const };
    if (!proxy) return globalThis.fetch(input, guarded);
    const { default: undici } = await import('undici');
    const dispatcher = new undici.EnvHttpProxyAgent({
      httpProxy: proxy,
      httpsProxy: proxy,
    });
    try {
      const proxied = { ...guarded, dispatcher } as RequestInit & {
        dispatcher: import('undici').Dispatcher;
      };
      const response = await globalThis.fetch(input, proxied);
      // fetch resolves on the response headers, but both callers read the body
      // afterwards (the token provider's response.json(), the card client's
      // request()). Destroying the dispatcher here would abort that read
      // (UND_ERR_DESTROYED) on every proxied call, so buffer the body first and
      // hand back a dispatcher-free Response; the destroy below then cannot
      // precede the read (R1-1).
      // fetch はレスポンスヘッダーの時点で resolve するが、どちらの呼び出し側もその後でボディを読む
      // （トークン取得の response.json()、カードクライアントの request()）。ここで dispatcher を破棄すると、
      // プロキシ経由の呼び出しのたびにその読み取りが中断される（UND_ERR_DESTROYED）。そこで先にボディを
      // バッファし、dispatcher に依存しない Response を返す。これで下の破棄が読み取りより先になることはない（R1-1）。
      // 【補足】204/205/304 はボディを持てないステータスなので、Response のコンストラクタに null を渡す
      // （空の ArrayBuffer でも渡すと例外になる）。
      const body = await response.arrayBuffer();
      const nullBodyStatus =
        response.status === 204 ||
        response.status === 205 ||
        response.status === 304;
      return new Response(nullBodyStatus ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } finally {
      await dispatcher.destroy().catch(() => undefined);
    }
  }) as typeof fetch;
}

/**
 * A cached gettoken provider mirroring the Legacy getProactiveToken: refresh a
 * minute early, and separate a dead credential (permanent errcode, definitive)
 * from a transient one. Failures are DingtalkCardRequestError so the card
 * sender's single classifier maps them to the adapter's rejected/unknown arm.
 *
 * 日本語
 * Legacy の getProactiveToken に倣った、キャッシュ付きの gettoken プロバイダー: 1 分早めに更新し、
 * 死んだ資格情報（恒久的な errcode、確定的）と一時的な失敗を区別する。失敗は DingtalkCardRequestError
 * なので、カード送信側の単一の分類器が、それをアダプターの rejected/unknown の分岐へ対応付ける。
 * 【補足】有効期限は expires_in（既定 7200 秒）から 60 秒引いた時刻（最低 60 秒）。
 * invalidateAccessToken は 401 を受けたときにカードクライアントから呼ばれ、キャッシュを捨てる。
 */
function createCardTokenProvider(
  credentials: ManagedDingtalkCardCredentials,
  egressFetch: typeof fetch,
) {
  let cached: { token: string; expiresAt: number } | undefined;
  return {
    getAccessToken: async (): Promise<string> => {
      if (cached && Date.now() < cached.expiresAt) return cached.token;
      const url = `${TOKEN_API}?appkey=${encodeURIComponent(
        credentials.clientId,
      )}&appsecret=${encodeURIComponent(credentials.clientSecret)}`;
      let data: {
        access_token?: string;
        expires_in?: number;
        errcode?: number;
      };
      try {
        const response = await egressFetch(url, {
          signal: AbortSignal.timeout(CARD_TOKEN_TIMEOUT_MS),
        });
        data = (await response.json()) as typeof data;
      } catch (error) {
        throw new DingtalkCardRequestError(
          `DingTalk access token fetch failed: ${String(error)}`,
          true,
        );
      }
      if (!data.access_token) {
        throw new DingtalkCardRequestError(
          `DingTalk access token request failed (errcode ${String(data.errcode)}).`,
          !PERMANENT_TOKEN_ERROR_CODES.has(Number(data.errcode)),
        );
      }
      cached = {
        token: data.access_token,
        expiresAt:
          Date.now() + Math.max(60, (data.expires_in ?? 7200) - 60) * 1000,
      };
      return data.access_token;
    },
    invalidateAccessToken: (token: string): void => {
      if (cached?.token === token) cached = undefined;
    },
  };
}

// 【補足】カード送信関数を作る。create が true なら createAndDeliver（新規カード）、false なら
// updateInstance（累積本文で既存カードを上書き）。カードの content 変数に本文を入れる。
function createCardSender(
  credentials: ManagedDingtalkCardCredentials,
  proxy?: string,
): NonNullable<ManagedDingtalkAdapterDeps['sendCardSegment']> {
  const egressFetch = createEgressFetch(proxy);
  const token = createCardTokenProvider(credentials, egressFetch);
  const client = new DingtalkInteractiveCardClient({
    robotCode: credentials.clientId,
    getAccessToken: token.getAccessToken,
    invalidateAccessToken: token.invalidateAccessToken,
    fetch: egressFetch,
    // The managed receipt is write-once: an unreadable or unconfirmed card
    // answer must land unknown, never accepted for an undelivered card (R1-2).
    // Legacy callers of the client stay tolerant.
    // managed の receipt は一度しか書けない: 読めない／確認できないカードの応答は unknown にすべきで、
    // 配信されていないカードを accepted にしてはならない（R1-2）。このクライアントの Legacy の呼び出し側は
    // 寛容なままにする。
    strictResponses: true,
  });
  return async (input: CardSegmentInput): Promise<void> => {
    try {
      if (input.create) {
        await client.createAndDeliver({
          templateId: input.templateId,
          outTrackId: input.outTrackId,
          target: input.target,
          cardParamMap: { content: input.body },
        });
      } else {
        await client.updateInstance({
          outTrackId: input.outTrackId,
          cardParamMap: { content: input.body },
        });
      }
    } catch (error) {
      // One classifier for the whole card path: a non-retryable card or token
      // error is definitive (rejected); a retryable status, a network failure
      // or a timeout is ambiguous (unknown). The adapter's arm is the same one
      // a failed webhook send takes.
      // カード経路全体で分類器は 1 つ: 再試行不可のカード／トークンのエラーは確定的（rejected）、再試行可能な
      // ステータス・ネットワーク障害・タイムアウトは曖昧（unknown）。アダプター側の分岐は Webhook 送信の
      // 失敗と同じものになる。
      throw webhookFailure(
        `DingTalk card send failed: ${String(error)}`,
        !isRetryableDingtalkCardError(error),
      );
    }
  };
}

// 【補足】proxy は CLI が解決したプロキシ URL、credentials はカード用（省略するとカード送信なし＝テキストのみ）。
// lock は proper-lockfile を動的 import し、retries: 0（待たずに即失敗）でディレクトリをロックする。
// `...(cond ? {...} : {})` はスプレッド構文で、条件が真のときだけプロパティを追加する書き方。
/** The production dependencies of the managed DingTalk adapter. （マネージド DingTalk アダプターの本番用依存） */
export function createManagedDingtalkDeps(
  proxy?: string,
  credentials?: ManagedDingtalkCardCredentials,
): ManagedDingtalkAdapterDeps {
  return {
    createStreamClient: (settings, onMessage) =>
      createStreamClient(settings, onMessage, proxy),
    sendWebhook: (webhook, text) => sendWebhook(webhook, text, proxy),
    ...(credentials
      ? { sendCardSegment: createCardSender(credentials, proxy) }
      : {}),
    lock: async (directory, onCompromised) => {
      const { default: lockfile } = await import('proper-lockfile');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      return lockfile.lock(directory, { retries: 0, onCompromised });
    },
  };
}

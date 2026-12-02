/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド WeCom アダプター（managed-wecom-adapter.ts の
// ManagedWecomAdapter）が使う「本番用の外部依存」（WeCom AI ボット SDK の WebSocket クライアント、
// メッセージ送信、接続状態、ファイルロック）を組み立てる。
// アダプター本体は依存を ManagedWecomAdapterDeps インターフェース経由で受け取るので、
// テストではこのファイルの代わりにモックを渡せる（依存性注入、Java の DI と同じ考え方）。
// createManagedWecomDeps() は packages/cli/src/commands/channel/managed-wecom.ts から呼ばれる。
import { WSClient } from '@wecom/aibot-node-sdk';
import type { WSClientOptions } from '@wecom/aibot-node-sdk';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { splitMarkdown } from '@qwen-code/channel-base/markdown-chunks';
import type {
  ManagedWecomAdapterDeps,
  WecomSettings,
  ManagedWecomStreamClient,
} from './managed-wecom-adapter.js';

// The production dependencies of the managed WeCom adapter. Both directions
// ride the SDK's authenticated WebSocket: inbound message.text frames are
// staged by the adapter, outbound segments go through sendMessage on the same
// client. The SDK pushes each inbound frame once with no ack and no provider
// redelivery, and a server kick (a new connection displaced this one) is
// fatal — reconnecting would displace the new owner in turn. See
// docs/design/2026-11-16-managed-channel-wecom-adapter.md.
//
// 日本語
// マネージド WeCom アダプターの本番用依存。送受信の両方向とも SDK の認証済み WebSocket を使う:
// 受信の message.text フレームはアダプターが受付（stage）し、送信セグメントは同じクライアントの
// sendMessage で送る。SDK は受信フレームを ACK 無し・プロバイダーの再配信無しで 1 回だけ届け、
// サーバーからの強制切断（kick: 新しい接続がこの接続を追い出した）は致命的とする —
// 再接続すると今度は新しい所有者を追い出してしまうため。
// docs/design/2026-11-16-managed-channel-wecom-adapter.md を参照。

// 【補足】認証完了を待つ上限（30 秒）。
const AUTHENTICATION_TIMEOUT_MS = 30_000;
// The Legacy channel's per-message markdown budgets; a ledger segment can be
// larger, so the deps split it and one receipt still covers the whole segment.
// 従来チャネルと同じ 1 メッセージあたりの markdown のバイト予算。台帳のセグメントはこれより
// 大きくなり得るので、ここで分割して送り、受領（receipt）は 1 つでセグメント全体を表す。
// 【補足】3800 は分割の目標サイズ、20,000 は 1 チャンクの絶対上限（コードブロック等を途中で
// 切らないために目標を超えることを許す範囲）【推測】。
const MARKDOWN_CHUNK_BYTES = 3800;
const MARKDOWN_MAX_CHUNK_BYTES = 20_000;

// 【補足】SDK の WSClient を包み、アダプターが期待する ManagedWecomStreamClient
// （connect/disconnect のみ）を作る。コールバック引数の意味:
// - onMessage: テキストメッセージ受信時（msgid と本文 JSON）
// - onStopped: 回復不能な停止（サーバーの kick）時
// - onClient: 送信に使う現在のクライアント（認証完了で設定、停止で undefined）
// - onReady: 送信可能か（認証済みか）の変化
// 内部状態 authenticated / established / stopped の組み合わせで、受信を受け付けるか、
// kick を致命的とみなすかを判断する。
function createStreamClient(
  settings: WecomSettings,
  onMessage: (messageId: string, data: string) => void,
  onStopped: (reason: string) => void,
  onClient: (client: WSClient | undefined) => void,
  onReady: (ready: boolean) => void,
): ManagedWecomStreamClient {
  const options: WSClientOptions = {
    botId: settings.botId,
    secret: settings.secret,
    // A transient disconnect or a mid-session credential rotation heals by
    // retry, mirroring the DingTalk deps' forever-retry discipline; the SDK's
    // heartbeat and missed-pong detection drive the reconnect. Only a server
    // kick stops the adapter (below).
    // 一時的な切断やセッション途中の認証情報ローテーションは再試行で回復させる（DingTalk の依存と
    // 同じ無限再試行の方針）。再接続は SDK のハートビートと pong 欠落の検知が駆動する。
    // アダプターを止めるのはサーバーの kick だけ（下記）。
    // 【補足】-1 は「回数無制限」を意味する SDK の設定値。
    maxReconnectAttempts: -1,
    maxAuthFailureAttempts: -1,
    // 【補足】SDK のログは debug/info を捨て、warn/error だけを長さ制限・サニタイズして stderr に出す。
    logger: {
      debug: () => {},
      info: () => {},
      warn: (message: string) =>
        process.stderr.write(
          `Managed WeCom SDK warn: ${sanitizeLogText(message, 200)}\n`,
        ),
      error: (message: string) =>
        process.stderr.write(
          `Managed WeCom SDK error: ${sanitizeLogText(message, 200)}\n`,
        ),
    },
  };
  if (settings.wsUrl) options.wsUrl = settings.wsUrl;
  const client = new WSClient(options);
  let authenticated = false;
  // Whether the initial handshake ever completed, tracked separately from
  // current send readiness: a server kick is terminal once this stream has been
  // established, even while a replacement socket is still reauthenticating
  // (authenticated false). Gating the kick on authenticated would ignore a kick
  // that lands in that window, leaving the adapter holding its entry lock and
  // deregistering the replacement owner's row on shutdown.
  // 最初のハンドシェイクが一度でも完了したかどうか。現在の送信可否とは別に追跡する:
  // このストリームが一度確立した後は、代わりのソケットが再認証中（authenticated が false）でも
  // サーバーの kick は終端扱い。kick の判定を authenticated で行うと、その隙間に届いた kick を
  // 無視してしまい、アダプターはエントリのロックを握ったまま、停止時に後任の所有者の行を
  // 登録解除してしまう。
  let established = false;
  let stopped = false;
  let loggedNonText = false;
  // Hoisted so disconnect() can interrupt a pending connect() instead of
  // leaving it to reject 30s later as a misleading authentication timeout.
  // 外側のスコープに置くことで、disconnect() が待機中の connect() を中断できるようにする
  // （30 秒後に誤解を招く「認証タイムアウト」として reject させないため）。
  let interruptConnect: ((error: Error) => void) | undefined;

  // The managed path serves text only; the SDK emits message.<msgtype> per
  // type, so a non-text frame would otherwise vanish with no trace on a
  // provider that never redelivers. Name the drop once (latched).
  // マネージド経路はテキストのみ扱う。SDK は msgtype ごとに message.<msgtype> を発行するので、
  // そのままではテキスト以外のフレームは再配信の無いプロバイダー上で痕跡も無く消えてしまう。
  // そこで破棄したことを 1 回だけ（ラッチして）ログに出す。
  // 【補足】client.on(イベント名, リスナー) は Node.js の EventEmitter 形式のイベント購読。
  client.on('message', (frame) => {
    if (!authenticated || stopped) return;
    const msgtype = frame.body?.msgtype;
    if (msgtype && msgtype !== 'text' && !loggedNonText) {
      loggedNonText = true;
      process.stderr.write(
        `Managed WeCom dropped a non-text frame (msgtype ${sanitizeLogText(String(msgtype), 40)}); the managed path serves text only (the provider does not redeliver).\n`,
      );
    }
  });
  client.on('message.text', (frame) => {
    if (!authenticated || stopped) return;
    const body = frame.body;
    const msgid =
      body && typeof body.msgid === 'string' && body.msgid.trim()
        ? body.msgid
        : undefined;
    // A frame without a msgid cannot be deduped across restarts; drop it
    // instead of admitting an event the settled window can never recognize.
    // msgid の無いフレームは再起動をまたいで重複排除できない。決着済みウィンドウ（recent）が
    // 決して認識できないイベントを受け付ける代わりに破棄する。
    if (!msgid) {
      process.stderr.write(
        'Managed WeCom message without a msgid is dropped.\n',
      );
      return;
    }
    try {
      onMessage(msgid, JSON.stringify(body));
    } catch (error) {
      // The adapter's onMessage owns its error boundary; this catches a
      // serialization failure so it cannot throw through the SDK's socket
      // handler.
      // アダプターの onMessage は自前でエラーを処理する。ここで捕まえるのはシリアライズ失敗で、
      // それが SDK のソケットハンドラーまで例外として伝わらないようにする。
      process.stderr.write(
        `Managed WeCom message ${sanitizeLogText(msgid, 100)} ignored: ${sanitizeLogText(String(error), 200)}\n`,
      );
    }
  });
  client.on('event.disconnected_event', () => {
    // Gate on establishment, not current readiness: after the first successful
    // connection every kick is fatal, including one that arrives while the
    // replacement socket is still reauthenticating (authenticated false). The
    // initial handshake's own onKicked listener handles a pre-establishment
    // kick; this persistent handler owns every kick after it.
    // 判定は現在の送信可否ではなく「確立済みか」で行う: 最初の接続成功後の kick はすべて致命的で、
    // 代わりのソケットが再認証中（authenticated が false）に届いたものも含む。確立前の kick は
    // 初回ハンドシェイク側の onKicked リスナーが処理し、確立後の kick はすべてこの常設ハンドラーが担う。
    if (!established || stopped) return;
    stopped = true;
    authenticated = false;
    onReady(false);
    onClient(undefined);
    onStopped('a new connection displaced this one (server kick)');
  });
  client.on('error', (error) => {
    process.stderr.write(
      `Managed WeCom SDK error: ${sanitizeLogText(error.message, 200)}\n`,
    );
  });
  // Readiness tracks AUTHENTICATION, not the socket reaching OPEN: the SDK
  // marks isConnected at WebSocket.OPEN, before the subscribe acknowledgement.
  // Claiming deliveries in that window would send on a socket that may still
  // fail authentication, settling the reply unknown. Clear readiness on every
  // disconnect and restore it on each authenticated event (the SDK re-emits it
  // on every successful reconnect).
  // 送信可否は「認証」を追跡し、ソケットが OPEN になったことではない: SDK は WebSocket.OPEN の時点で
  // isConnected を立てるが、これは購読（subscribe）の確認応答より前。その隙間で配信を引き受けると、
  // まだ認証に失敗し得るソケットで送ることになり、返信が unknown で決着してしまう。
  // 切断のたびに送信可否を下ろし、authenticated イベントのたびに戻す（SDK は再接続に成功するたびに
  // このイベントを再発行する）。
  client.on('authenticated', () => {
    authenticated = true;
    onReady(true);
  });
  client.on('disconnected', (reason) => {
    authenticated = false;
    onReady(false);
    process.stderr.write(
      `Managed WeCom WebSocket ${sanitizeLogText(reason, 200)}.\n`,
    );
  });

  return {
    // The SDK's connect() returns this synchronously; only the authenticated
    // event means the stream can actually receive frames. Bound the wait so a
    // blocked upgrade or a silent auth failure becomes a rejection, not a
    // deaf start. The first failure surfaces to the operator; the error text
    // is sanitized because SDK errors can carry credential material.
    // SDK の connect() は同期的に戻り、実際にフレームを受信できると分かるのは authenticated
    // イベントだけ。待ち時間に上限を設け、アップグレードの停止や無言の認証失敗を「何も聞こえない
    // まま起動した」状態ではなく reject にする。最初の失敗は運用者に見せる。SDK のエラーには
    // 認証情報が含まれ得るので、エラー文はサニタイズする。
    // 【補足】finish() は成功・失敗・タイムアウト・kick・中断のいずれでも 1 回だけ決着させる共通処理
    // （settled フラグで二重決着を防ぎ、タイマーと一時リスナーを必ず片付ける）。
    connect: () =>
      new Promise<void>((resolve, reject) => {
        let settled = false;
        const detach = () => {
          client.off('authenticated', onAuth);
          client.off('error', onError);
          client.off('event.disconnected_event', onKicked);
        };
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          interruptConnect = undefined;
          clearTimeout(timer);
          detach();
          if (error) {
            authenticated = false;
            onReady(false);
            onClient(undefined);
            try {
              client.disconnect();
            } catch {
              // cleanup must not mask the original connection error
              // 後片付けの失敗で元の接続エラーを覆い隠してはならない
            }
            reject(error);
          } else {
            established = true;
            authenticated = true;
            onReady(true);
            onClient(client);
            resolve();
          }
        };
        const onAuth = () => finish();
        const onError = (error: Error) =>
          finish(
            new Error(
              `WeCom authentication failed: ${sanitizeLogText(error.message, 200)}`,
            ),
          );
        const onKicked = () =>
          finish(
            new Error('WeCom authentication interrupted by a server kick.'),
          );
        const timer = setTimeout(
          () => finish(new Error('WeCom authentication timed out.')),
          AUTHENTICATION_TIMEOUT_MS,
        );
        timer.unref?.();
        client.on('authenticated', onAuth);
        client.on('error', onError);
        client.on('event.disconnected_event', onKicked);
        interruptConnect = (error) => finish(error);
        client.connect();
      }),
    disconnect: () => {
      stopped = true;
      authenticated = false;
      onReady(false);
      onClient(undefined);
      // Interrupt a pending handshake promptly with the stop reason rather
      // than letting it time out 30s later as a credential error.
      // 待機中のハンドシェイクを停止理由付きで即座に中断する。30 秒後に認証情報のエラーとして
      // タイムアウトさせない。
      interruptConnect?.(
        new Error('WeCom connection stopped before authentication.'),
      );
      client.disconnect();
    },
  };
}

async function sendMessage(
  client: WSClient | undefined,
  chatId: string,
  text: string,
): Promise<void> {
  if (!client || !client.isConnected) {
    // A disconnected client proves nothing about the provider's state; the
    // adapter classifies the failure unknown and the receipt re-drives.
    // 未接続のクライアントからはプロバイダー側の状態について何も分からない。アダプターはこの失敗を
    // unknown に分類し、受領（receipt）処理が再実行を駆動する。
    throw new Error(
      'WeCom client is not connected; the send outcome is unknown.',
    );
  }
  // A ledger segment can exceed the per-message markdown budget; split it
  // with the shared structure-aware splitter and send the chunks in order.
  // The SDK bounds each chunk by its own reply-ack timeout. A failure after
  // some chunks were delivered stays unknown (partially delivered, not never
  // sent) — the adapter's all-unknown classification already guarantees it.
  // 台帳のセグメントは 1 メッセージの markdown 予算を超え得るので、共通の構造を意識した分割器で
  // 分割し、順番に送る。各チャンクは SDK 自身の返信 ACK タイムアウトで時間制限される。
  // 一部のチャンクを送った後の失敗は unknown のまま（「一度も送っていない」ではなく「部分的に配信済み」）—
  // アダプターが失敗をすべて unknown に分類するので、それが保証される。
  const chunks = splitMarkdown(text, {
    targetLength: MARKDOWN_CHUNK_BYTES,
    maxLength: MARKDOWN_MAX_CHUNK_BYTES,
    unit: 'utf8',
  });
  for (const chunk of chunks) {
    await client.sendMessage(chatId, {
      msgtype: 'markdown',
      markdown: { content: chunk },
    });
  }
}

/** The production dependencies of the managed WeCom adapter. （マネージド WeCom アダプターの本番用依存） */
export function createManagedWecomDeps(): ManagedWecomAdapterDeps {
  // The send path rides the stream's live client; the factory holds the
  // current instance so sendMessage and the stream cannot drift apart.
  // 送信経路はストリームの稼働中クライアントを使う。ファクトリーが現在のインスタンスを保持するので、
  // sendMessage とストリームが別のクライアントを指すことは無い。
  let current: WSClient | undefined;
  // Authentication readiness of the live socket (see createStreamClient): the
  // claim phase gates on this, not on the socket merely reaching OPEN.
  // 稼働中ソケットの認証済み状態（createStreamClient を参照）。引き受け（claim）段階は、
  // ソケットが単に OPEN になったことではなく、これで可否を判断する。
  let ready = false;
  return {
    createStreamClient: (settings, onMessage, onStopped) =>
      createStreamClient(
        settings,
        onMessage,
        onStopped,
        (client) => {
          current = client;
        },
        (value) => {
          ready = value;
        },
      ),
    sendMessage: (chatId, text) => sendMessage(current, chatId, text),
    isConnected: () => ready,
    // 【補足】状態ディレクトリに対する排他ロック（proper-lockfile）。retries: 0 なので既に他の
    // インスタンスが握っていれば即座に失敗する。onCompromised はロックが奪われた・失われたことを
    // 検知したときに呼ばれる。戻り値はロック解除関数（Promise）。
    // proper-lockfile は使う時だけ動的 import して、パッケージ読み込み時の負荷を避ける【推測】。
    lock: async (directory, onCompromised) => {
      const { default: lockfile } = await import('proper-lockfile');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      return lockfile.lock(directory, { retries: 0, onCompromised });
    },
  };
}

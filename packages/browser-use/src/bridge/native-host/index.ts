#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Chrome が起動する Native Messaging Host 本体（dist/native-host.js）。
// Chrome 拡張とは stdin/stdout（Native Messaging）で、複数の SDK クライアント
// （ChromeExtensionTransport）とは UNIX ソケット（Windows は名前付きパイプ）で通信し、両者を中継する。
// ライフサイクル:
//   1. 拡張から stdin に hello が届く → 拡張 ID・版を検証して start()
//   2. start(): 発見用ディレクトリとソケットを準備して listen し、発見用記録ファイル（JSON）を書き出す
//   3. SDK クライアントが接続 → client.hello を検証 → 拡張へ session.open を送り、OK なら
//      クライアントに hello（browserSessionId 付き）を返して active にする
//   4. 以降、クライアントの request を拡張へ転送し、拡張の response / event を該当クライアントへ戻す
//   5. stdin の終了（拡張側の切断）やシグナルで shutdown() し、自分のソケットと記録を削除して終了
// モジュールのトップレベルで状態（clients, pending など）を持つ、1 プロセス 1 インスタンスの設計。
// インストールは src/native-host-installer.ts（scripts/native-host-setup.ts 経由）が行う。
import { randomUUID } from 'node:crypto';
import { chmod, lstat, rename, unlink, writeFile } from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_IDS,
  defaultChromeBridgeSocketPath,
  type BridgeHello,
} from '../protocol.js';
import {
  chromeDiscoveryDirectory,
  profileSocketPath,
  prepareDiscoveryDirectory,
} from '../discovery.js';
import {
  prepareSocketDirectory,
  verifySocketPeerPath,
} from '../socket-path.js';
import { encodeFrame, FrameDecoder } from '../transport/framing.js';
import { encodeNativeMessagingOutput } from './native-messaging-output.js';
import {
  currentSocketIdentity,
  isAddressInUse,
  listen,
  recoverStaleSocketAndListen,
  unlinkOwnedSocket,
  type SocketIdentity,
} from './listener.js';

// 【補足】接続中の SDK クライアント。state の遷移:
//   opening（拡張に session.open 送信中）→ active（要求の中継可）→ closing（session.close 送信中）→ closed
// reason は終了理由（自発的な close か、切断か）で、拡張側の後始末の仕方に影響する。
interface Client {
  socket: Socket;
  id: string;
  state: 'opening' | 'active' | 'closing' | 'closed';
  reason?: 'graceful' | 'disconnected';
}
// 【補足】拡張へ送信して応答待ちのリクエスト。拡張向けには新しい UUID を振り直し、
// originalId（クライアントが付けた元の id）で応答を元のクライアントに返す。
interface Pending {
  client: Client;
  originalId?: string;
  method: string;
  timer: NodeJS.Timeout;
}

// 【補足】Host プロセスごとの ID。発見用の記録ファイル名・ソケット名に使われる。
// QWEN_BROWSER_USE_SOCKET_PATH で上書きされている場合（テスト用の managed-chrome など）は
// 発見機構を使わず、固定のソケットパスで待ち受け、記録ファイルも書かない。
const hostInstanceId = randomUUID();
const directory = chromeDiscoveryDirectory();
const overridden = Boolean(process.env['QWEN_BROWSER_USE_SOCKET_PATH']?.trim());
const socketPath = overridden
  ? defaultChromeBridgeSocketPath()
  : profileSocketPath(directory, hostInstanceId);
const discoveryPath = overridden
  ? undefined
  : join(directory, `${hostInstanceId}.json`);
const decoder = new FrameDecoder();
const clients = new Map<string, Client>();
const sockets = new Set<Socket>();
const pending = new Map<string, Pending>();
const server = createServer(accept);
let hello: BridgeHello | undefined;
let identity: SocketIdentity | undefined;
let outputSequence = 0;
let closing = false;
let starting: Promise<void> | undefined;
// 【補足】起動後 10 秒以内に拡張から hello が来て start() が完了しなければ異常終了する。
// `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける）。
const startupTimer = setTimeout(() => void shutdown(1), 10_000);
// Protocol 2 CLIs listen on `bridge.sock` in the socket base (the parent of
// the discovery directory) and wait for their own Native Host, which this
// extension no longer launches. Greet each new such listener once with this
// protocol's hello so it reports that Qwen Code must be updated instead of a
// generic connection timeout.
//
// 日本語
// プロトコル 2 の CLI は、ソケットベース（発見用ディレクトリの親）の `bridge.sock` で待ち受け、
// 自分用の Native Host が来るのを待つ。しかしこの拡張はもうそれを起動しない。そこで、そうした
// 新しい待ち受けごとに 1 回だけ、このプロトコルの hello を送って挨拶する。これにより古い CLI は
// 汎用的な接続タイムアウトではなく「Qwen Code を更新する必要がある」と報告できる。
const legacySocketPath = overridden
  ? undefined
  : join(dirname(directory), 'bridge.sock');
let legacyTimer: NodeJS.Timeout | undefined;
let greetedLegacySocket: string | undefined;

// 【補足】拡張へメッセージを送る（stdout に Native Messaging 形式で書く。1 MB 超は分割）。
function sendNative(message: unknown): void {
  if (closing) return;
  for (const frame of encodeNativeMessagingOutput(
    message,
    String(++outputSequence),
  ))
    process.stdout.write(frame);
}

// 【補足】クライアントに代わって拡張へリクエストを送り、135 秒のタイムアウトを仕掛ける
// （SDK 側の CDP_REQUEST_TIMEOUT_MS=130 秒より少し長くし、SDK 側の期限切れが先に出るようにしている【推測】）。
// タイムアウト時の扱い:
//   - session.open: 開設に失敗したとみなし、session.close を送ってソケットを破棄
//   - session.close: クライアントを closed にして破棄
//   - それ以外: 元の要求があれば OPERATION_TIMEOUT エラーを応答する
// timer.unref() により、このタイマーだけではプロセスの終了を妨げない。
function request(
  client: Client,
  method: string,
  params: Record<string, unknown>,
  originalId?: string,
): void {
  const id = randomUUID();
  const timer = setTimeout(() => {
    pending.delete(id);
    if (method === 'session.open') {
      // Native Messaging delivers open first; the extension registers it synchronously.
      // Native Messaging は open を先に届け、拡張はそれを同期的に登録する。
      // 【補足】つまり後続の session.close も必ず open の後に処理されるので、ここで close を送っても安全。
      client.reason ??= 'disconnected';
      client.state = 'closing';
      request(client, 'session.close', { reason: client.reason });
      client.socket.destroy();
      return;
    }
    if (method === 'session.close') {
      client.state = 'closed';
      clients.delete(client.id);
      client.socket.destroy();
    }
    if (originalId !== undefined)
      respond(client, originalId, false, undefined, {
        code: 'OPERATION_TIMEOUT',
        message: `Browser Host request timed out: ${method}`,
      });
  }, 135_000);
  timer.unref();
  pending.set(id, { client, method, originalId, timer });
  sendNative({
    type: 'request',
    id,
    browserSessionId: client.id,
    method,
    params,
  });
}

// 【補足】クライアントへ BridgeResponse をソケット経由で返す（既に切断済みなら何もしない）。
function respond(
  client: Client,
  id: string,
  ok: boolean,
  result?: unknown,
  error?: unknown,
): void {
  if (!client.socket.destroyed)
    client.socket.write(
      encodeFrame({
        type: 'response',
        browserSessionId: client.id,
        id,
        ok,
        result,
        error,
      }),
    );
}

// 【補足】クライアントの終了処理を開始する。opening 中は session.open の応答処理側で
// reason を見て閉じるため、ここでは reason を記録するだけで戻る。二重 close も防ぐ。
function closeClient(
  client: Client,
  reason: 'graceful' | 'disconnected',
  originalId?: string,
): void {
  client.reason ??= reason;
  if (
    client.state === 'opening' ||
    client.state === 'closing' ||
    client.state === 'closed'
  )
    return;
  client.state = 'closing';
  request(client, 'session.close', { reason: client.reason }, originalId);
}

// 【補足】SDK クライアントからの新規ソケット接続を処理する。
// - 10 秒以内に client.hello が来なければ切断
// - client.hello: 拡張から hello を受信済みで、プロトコル版が一致し、指定された
//   extensionInstanceId / hostInstanceId（あれば）が自分と一致する場合だけ受け入れる
//   （版不一致は EXTENSION_VERSION_MISMATCH のエラーフレームを送って閉じる）
// - 以降は active 状態で、自分の browserSessionId 付きの request だけを中継する。
//   想定外のメッセージは即切断（fail closed）
function accept(socket: Socket): void {
  if (closing) {
    socket.destroy();
    return;
  }
  sockets.add(socket);
  const frames = new FrameDecoder();
  let client: Client | undefined;
  const timer = setTimeout(() => socket.destroy(), 10_000);
  timer.unref();
  socket.on('error', () => undefined);
  socket.on('close', () => {
    clearTimeout(timer);
    sockets.delete(socket);
    if (client !== undefined && !closing) closeClient(client, 'disconnected');
  });
  socket.on('data', (chunk) => {
    try {
      for (const message of frames.push(chunk)) {
        if (!isObject(message)) {
          socket.destroy();
          return;
        }
        if (client === undefined) {
          if (message.type !== 'client.hello' || hello === undefined) {
            socket.destroy();
            return;
          }
          clearTimeout(timer);
          if (
            message.protocolVersion !== CHROME_BRIDGE_PROTOCOL_VERSION ||
            hello.protocolVersion !== CHROME_BRIDGE_PROTOCOL_VERSION
          ) {
            socket.end(
              encodeFrame({
                type: 'error',
                code: 'EXTENSION_VERSION_MISMATCH',
                message:
                  'Browser Use CLI, Native Host and Chrome extension versions must match. Update Qwen Code, run native-host-setup.js install, and reload the extension at chrome://extensions.',
              }),
            );
            return;
          }
          if (
            (message.extensionInstanceId !== undefined &&
              message.extensionInstanceId !== hello.extensionInstanceId) ||
            (message.hostInstanceId !== undefined &&
              message.hostInstanceId !== hostInstanceId)
          ) {
            socket.destroy();
            return;
          }
          client = { socket, id: randomUUID(), state: 'opening' };
          clients.set(client.id, client);
          request(client, 'session.open', {});
          continue;
        }
        if (
          client.state !== 'active' ||
          message.type !== 'request' ||
          typeof message.id !== 'string' ||
          typeof message.method !== 'string' ||
          !isObject(message.params) ||
          message.browserSessionId !== client.id ||
          message.method === 'session.open'
        ) {
          socket.destroy();
          return;
        }
        if (message.method === 'session.close')
          closeClient(client, 'graceful', message.id);
        else request(client, message.method, message.params, message.id);
      }
    } catch {
      socket.destroy();
    }
  });
}

// 【補足】拡張の hello を受けて Host を開始する。
// 1. ディレクトリ準備 → listen（EADDRINUSE なら残骸ソケットを掃除して再試行）
// 2. ソケットの dev/ino を記録し、権限を 0600 に
// 3. 発見用記録ファイルを一時ファイルに書いてから rename（アトミックな置換。読み手が書きかけの
//    JSON を読まないようにするため）
// 4. 起動タイマーを解除し、旧プロトコル CLI への挨拶を 1 秒ごとに試みるタイマーを開始
async function start(extensionHello: BridgeHello): Promise<void> {
  hello = extensionHello;
  if (!overridden) await prepareDiscoveryDirectory(directory);
  await prepareSocketDirectory(socketPath);
  try {
    await listen(server, socketPath);
  } catch (error) {
    if (
      !isAddressInUse(error) ||
      !(await recoverStaleSocketAndListen(server, socketPath))
    )
      throw error;
  }
  identity = await currentSocketIdentity(socketPath);
  if (process.platform !== 'win32') await chmod(socketPath, 0o600);
  if (discoveryPath !== undefined) {
    const temporary = `${discoveryPath}.tmp`;
    try {
      await writeFile(
        temporary,
        JSON.stringify({
          extensionInstanceId: hello.extensionInstanceId,
          hostInstanceId,
          protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
          extensionProtocolVersion: hello.protocolVersion,
          socketPath,
          pid: process.pid,
        }),
        { mode: 0o600 },
      );
      await rename(temporary, discoveryPath);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
  clearTimeout(startupTimer);
  if (
    legacySocketPath !== undefined &&
    hello.protocolVersion === CHROME_BRIDGE_PROTOCOL_VERSION
  ) {
    legacyTimer = setInterval(() => void greetLegacyClient(), 1_000);
    legacyTimer.unref();
    void greetLegacyClient();
  }
}

// 【補足】旧プロトコル（2）の CLI のソケットがあれば、新しい hello を 1 回だけ送る。
// 本人所有のソケットであることを確認してから接続する（他人のソケットへの送信を防ぐ）。
async function greetLegacyClient(): Promise<void> {
  if (legacySocketPath === undefined || hello === undefined || closing) return;
  const info = await lstat(legacySocketPath).catch(() => undefined);
  if (!info?.isSocket() || info.uid !== process.getuid?.()) return;
  // Filesystems reuse a freed inode for the next socket at the same path, so
  // the creation time is what tells a restarted CLI's listener apart.
  // ファイルシステムは解放された inode を同じパスの次のソケットに再利用するため、
  // 再起動した CLI の待ち受けを区別できるのは作成時刻である。
  const key = `${info.dev}:${info.ino}:${info.birthtimeMs || info.ctimeMs}`;
  if (key === greetedLegacySocket) return;
  greetedLegacySocket = key;
  try {
    await verifySocketPeerPath(legacySocketPath);
  } catch {
    return;
  }
  const legacy = connect(legacySocketPath);
  legacy.on('error', () => undefined);
  legacy.setTimeout(5_000, () => legacy.destroy());
  legacy.once('connect', () =>
    legacy.end(
      encodeFrame({
        type: 'hello',
        protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
        extensionId: hello!.extensionId,
        extensionInstanceId: hello!.extensionInstanceId,
      }),
    ),
  );
}

// 【補足】Host の終了処理（冪等）。待機中の要求とソケットを破棄し、stdin を閉じ、自分のソケットと
// 発見用記録を削除してから終了する。後始末が詰まっても 2 秒後には強制終了する。
async function shutdown(code = 0): Promise<void> {
  if (closing) return;
  closing = true;
  clearTimeout(startupTimer);
  clearInterval(legacyTimer);
  for (const item of pending.values()) clearTimeout(item.timer);
  pending.clear();
  for (const socket of sockets) socket.destroy();
  process.stdin.destroy();
  const deadline = setTimeout(() => process.exit(code), 2_000);
  deadline.unref();
  await starting?.catch(() => undefined);
  // server.close() unlinks a Unix pathname even if another listener replaced it.
  // This dedicated process can close its descriptors by exiting after guarded cleanup.
  //
  // 日本語
  // server.close() は、別の待ち受けがパスを置き換えていても UNIX のパス名を unlink してしまう。
  // この専用プロセスは、保護付きの後始末（自分のソケットのときだけ削除）の後に終了することで
  // ディスクリプタを閉じればよい（そのため server.close() は呼ばない）。
  await unlinkOwnedSocket(socketPath, identity);
  if (discoveryPath !== undefined)
    await unlink(discoveryPath).catch(() => undefined);
  process.exit(code);
}

// 【補足】拡張（Chrome）からの stdin メッセージ処理。種類ごとの扱い:
//   - 最初のメッセージ: 信頼済み拡張 ID・妥当な版・instanceId を持つ hello なら start()、そうでなければ終了
//   - event: browserSessionId に対応する active なクライアントへそのまま転送
//   - response: pending と照合し、session.open なら active 化して hello を返す（開設中に切断済みなら
//     すぐ close）。それ以外は元のクライアントへ応答し、session.close ならソケットを閉じる
process.stdin.on('data', (chunk: Buffer) => {
  try {
    for (const message of decoder.push(chunk)) {
      if (!isObject(message)) continue;
      if (hello === undefined && starting === undefined) {
        if (
          message.type !== 'hello' ||
          !CHROME_EXTENSION_IDS.includes(message.extensionId as string) ||
          typeof message.protocolVersion !== 'number' ||
          typeof message.extensionInstanceId !== 'string' ||
          message.extensionInstanceId.length === 0 ||
          message.extensionInstanceId.length > 128
        ) {
          // stdout is the Native Messaging channel and the extension discards
          // the disconnect reason, so stderr is the only place this rejection
          // can be read; Chrome writes it to the extension's error log.
          //
          // 日本語
          // stdout は Native Messaging の通信路で、拡張は切断理由を捨ててしまうため、この拒否理由を
          // 読める場所は stderr しかない。Chrome は stderr を拡張のエラーログに書き出す。
          process.stderr.write(
            'Qwen Browser Use Host: refusing a hello from extension ' +
              JSON.stringify(message.extensionId) +
              ' with protocol ' +
              JSON.stringify(message.protocolVersion) +
              '\n',
          );
          void shutdown(1);
          return;
        }
        starting = start(message as unknown as BridgeHello);
        void starting.catch(() => shutdown(1));
        continue;
      }
      if (
        message.type === 'event' &&
        typeof message.browserSessionId === 'string'
      ) {
        const client = clients.get(message.browserSessionId);
        if (client?.state === 'active' && !client.socket.destroyed)
          client.socket.write(encodeFrame(message));
        continue;
      }
      if (message.type !== 'response' || typeof message.id !== 'string')
        continue;
      const item = pending.get(message.id);
      if (item === undefined || item.client.id !== message.browserSessionId)
        continue;
      pending.delete(message.id);
      clearTimeout(item.timer);
      const client = item.client;
      if (item.method === 'session.open') {
        if (!message.ok) {
          clients.delete(client.id);
          client.state = 'closed';
          client.socket.destroy();
          continue;
        }
        client.state = 'active';
        if (client.reason !== undefined || client.socket.destroyed)
          closeClient(client, client.reason ?? 'disconnected');
        else
          client.socket.write(
            encodeFrame({
              ...hello,
              hostInstanceId,
              browserSessionId: client.id,
            }),
          );
      } else {
        if (item.originalId !== undefined)
          respond(
            client,
            item.originalId,
            message.ok === true,
            message.result,
            message.error,
          );
        if (item.method === 'session.close') {
          client.state = 'closed';
          clients.delete(client.id);
          client.socket.end();
        }
      }
    }
  } catch {
    void shutdown(1);
  }
});
// 【補足】Chrome は拡張側の接続が切れると Host の stdin を閉じる。それを終了の合図とする。
process.stdin.on('end', () => void shutdown());
process.stdin.on('error', () => void shutdown(1));
process.stdout.on('error', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

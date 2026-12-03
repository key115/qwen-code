/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dialing an inbox: write one frame and hang up, or ask whether anything
 * is listening.
 *
 * No pooling and no persistent link. Messages are rare, an address is
 * stable for its session's lifetime, and a short-lived connection makes a
 * dead peer show up at once as a refused dial rather than as a write into a
 * broken pipe.
 *
 * 日本語
 * 受信箱（inbox）への接続: フレームを 1 つ書いて切断する、または何かが待ち受けているかを確認する。
 *
 * コネクションプーリングも常時接続もしない。メッセージはまれで、宛先はセッションの生存期間中変わらないし、
 * 短命な接続にすれば、死んだピアは「壊れたパイプへの書き込み」ではなく「接続拒否」として即座に判明するから。
 *
 * 【補足】このファイルの役割: UNIX ドメインソケット（Windows では名前付きパイプ）の送信側クライアント。
 *   - sendPeerFrame(): 1 フレーム送信（endpoint.ts の send() と受領通知の返送から呼ばれる）
 *   - probePeerSocketVerdict(): 生存確認（directory.ts の reachableEntries() から呼ばれる）
 * Node の net.connect({ path }) はファイルパスを指定するとローカルソケットに接続する。
 */

import * as net from 'node:net';
import * as path from 'node:path';
import {
  buildAuthLine,
  encodePeerFrame,
  MAX_FRAME_CHARS,
  type PeerFrame,
} from './frames.js';

/** Give up on a peer that accepts a connection and never drains it. （接続は受け付けたが一向に読み出さないピアを見限るまでの時間） */
export const SEND_TIMEOUT_MS = 5_000;

/** How long a reachability probe waits for a local socket to answer. （到達性確認でローカルソケットの応答を待つ時間） */
export const PROBE_TIMEOUT_MS = 250;

/**
 * Most sends in flight at once. Each holds a descriptor until it settles,
 * and receipts are drawn by traffic other processes control; past this, a
 * send fails with `EBUSY` rather than taking the process's descriptors.
 *
 * 日本語
 * 同時に進行できる送信の最大数。各送信は完了するまでファイルディスクリプタを 1 つ保持し、
 * 受領通知（receipt）の量は他プロセスが制御するトラフィックで決まる。この数を超えると、
 * プロセスのディスクリプタを使い尽くす代わりに `EBUSY` で送信を失敗させる。
 */
export const MAX_CONCURRENT_SENDS = 64;

// 【補足】現在進行中の送信数（モジュール全体で共有するカウンター）。
let inFlightSends = 0;

// 【補足】sendPeerFrame() が reject するときのエラー。code は Node の errno 文字列（'ENOENT' 等）。
export class PeerSendError extends Error {
  /**
   * True when the failure is this process's own limit rather than anything
   * at the other end: nothing was dialed and nothing was written.
   *
   * 日本語
   * 失敗の原因が相手側ではなく、このプロセス自身の制限である場合に true。
   * その場合は接続も書き込みも一切行われていない。
   */
  readonly local: boolean;

  constructor(
    message: string,
    /** The errno behind the failure, when there is one. （失敗の原因となった errno。あれば） */
    readonly code: string | undefined,
    options: { local?: boolean } = {},
  ) {
    super(message);
    this.name = 'PeerSendError';
    this.local = options.local ?? false;
  }
}

/**
 * True for a path this process is willing to dial.
 *
 * An address is read from a file another process wrote, so it is input,
 * not fact: an absolute local path, or a local pipe on Windows. Nothing
 * relative, nothing that could reach another host.
 *
 * 日本語
 * このプロセスが接続してよいパスなら true。
 *
 * アドレスは他プロセスが書いたファイルから読んだものなので、事実ではなく「入力」として扱う。
 * 許可するのは絶対パスのローカルパス、または Windows のローカル名前付きパイプ（\\.\pipe\...）のみ。
 * 相対パスや、他ホストに届き得るもの（`//host/...` の UNC パスなど）は拒否する。
 * 【補足】NUL 文字を含むパスはパスの切り詰め攻撃に使われ得るので拒否している。
 */
export function isLocalIpcPath(candidate: string): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  if (candidate.includes('\0')) return false;
  if (process.platform === 'win32') {
    const normalized = candidate.replace(/\//g, '\\').toLowerCase();
    return (
      normalized.startsWith('\\\\.\\pipe\\') ||
      normalized.startsWith('\\\\?\\pipe\\')
    );
  }
  if (candidate.startsWith('//')) return false;
  return path.isAbsolute(candidate);
}

export interface SendPeerFrameOptions {
  /**
   * The token to present on the auth line: the recipient's `ipcToken`, or a
   * controller token. Leave it out for an inbox whose record advertises no
   * token.
   *
   * 日本語
   * 認証行で提示するトークン: 受信者の `ipcToken`、またはコントローラートークン。
   * レコードがトークンを公開していない受信箱に送るときは省略する。
   */
  authToken?: string;
  timeoutMs?: number;
}

/**
 * Write one frame to `socketPath`.
 *
 * Resolving means the frame was written and the peer closed the connection
 * — not that anything acted on it. Receipts are what say that.
 *
 * Rejects with a {@link PeerSendError}. `ENOENT` and `ECONNREFUSED` mean the
 * address is stale; `EAGAIN` and `EBUSY` mean the peer is alive but busy;
 * `ETIMEDOUT` means it accepted the connection and stopped reading, and may
 * still read the frame later; `EMSGSIZE` means the frame was too long to
 * send at all.
 *
 * 日本語
 * `socketPath` にフレームを 1 つ書き込む。
 *
 * resolve は「フレームを書き込み、相手が接続を閉じた」ことを意味し、何かがそれに対処したことは意味しない。
 * それを伝えるのは受領通知（receipt）。
 *
 * 失敗時は {@link PeerSendError} で reject する。`ENOENT` と `ECONNREFUSED` はアドレスが古い（相手がいない）、
 * `EAGAIN` と `EBUSY` は相手は生きているが混雑中、`ETIMEDOUT` は接続は受け付けたが読むのをやめた
 * （後で読む可能性はある）、`EMSGSIZE` はフレームが長すぎてそもそも送れない、を意味する。
 *
 * 【補足】処理の流れ:
 *   1. 事前チェック（ローカルパスか / サイズ上限 / 同時送信数）。失敗なら接続せずに reject
 *   2. net.connect で接続し、絶対期限タイマーを開始
 *   3. 'connect' で 認証行+フレーム を 1 回の end() で書いて送信側を閉じる
 *   4. 'close' で resolve、'error' かタイムアウトで reject。settle() は一度しか効かないよう settled フラグで守る
 * コールバック型の Socket API を `new Promise((resolve, reject) => ...)` で Promise に包む典型パターン。
 */
export function sendPeerFrame(
  socketPath: string,
  frame: PeerFrame,
  options: SendPeerFrameOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? SEND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    if (!isLocalIpcPath(socketPath)) {
      reject(
        new PeerSendError(
          `Refusing to dial a path that is not local: ${socketPath}`,
          undefined,
        ),
      );
      return;
    }
    const encoded = encodePeerFrame(frame);
    if (encoded.length - 1 > MAX_FRAME_CHARS) {
      reject(
        new PeerSendError(
          `The frame is ${encoded.length - 1} characters, over the ${MAX_FRAME_CHARS} a peer accepts`,
          'EMSGSIZE',
        ),
      );
      return;
    }
    if (inFlightSends >= MAX_CONCURRENT_SENDS) {
      reject(
        new PeerSendError(
          `Already sending ${inFlightSends} frames; not opening another connection`,
          'EBUSY',
          { local: true },
        ),
      );
      return;
    }

    const socket = net.connect({ path: socketPath });
    inFlightSends += 1;
    let settled = false;
    const settle = (error?: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      inFlightSends -= 1;
      if (error) {
        socket.destroy();
        reject(new PeerSendError(error.message, error.code));
      } else {
        resolve();
      }
    };
    // An absolute deadline rather than an idle timer, which any incoming
    // byte would reset.
    // アイドルタイマーではなく絶対期限にする。アイドルタイマーだと受信バイトが来るたびにリセットされるため。
    const deadline = setTimeout(() => {
      settle(
        Object.assign(new Error(`Timed out sending to ${socketPath}`), {
          code: 'ETIMEDOUT',
        }),
      );
    }, timeoutMs);
    socket.on('error', (error: NodeJS.ErrnoException) => settle(error));
    socket.on('connect', () => {
      // The auth line rides in the same write as the frame, so a partial
      // flush can never leave the frame stranded without its credentials.
      // 認証行はフレームと同じ write に乗せる。そうすれば部分的な書き出しが起きても、
      // 認証情報なしでフレームだけが取り残されることはない。
      socket.end(
        options.authToken !== undefined
          ? buildAuthLine(options.authToken) + encoded
          : encoded,
      );
    });
    socket.on('close', () => settle());
  });
}

/**
 * What a probe established. Only `dead` is a definitive negative; `unknown`
 * — a timeout, a permission error, descriptor exhaustion — establishes
 * nothing.
 *
 * 日本語
 * 到達性確認（probe）で判明したこと。確定的な否定は `dead` だけで、`unknown`
 * （タイムアウト、権限エラー、ディスクリプタ枯渇）は何も確定しない。
 */
export type PeerSocketVerdict = 'alive' | 'dead' | 'unknown';

/**
 * Dial `socketPath` and report what that established.
 *
 * A full listen backlog (`EAGAIN`, `EBUSY`) is a busy peer, so alive. A
 * missing path or a socket file nothing holds (`ENOENT`, `ECONNREFUSED`) is
 * dead: a socket file outlives a crash, and only a dial tells the two apart.
 *
 * 日本語
 * `socketPath` に接続を試み、それで何が判明したかを報告する。
 *
 * listen バックログが満杯（`EAGAIN`, `EBUSY`）は混雑中のピアなので生存（alive）。パスが無い、
 * または誰も保持していないソケットファイル（`ENOENT`, `ECONNREFUSED`）は死亡（dead）。
 * ソケットファイルはクラッシュ後も残るので、両者を見分けられるのは実際の接続だけ。
 * 【補足】接続できたら何も送らずに即 destroy する。deadline.unref() は、このタイマーだけが残っていても
 * Node プロセスの終了を妨げないようにする指定。
 */
export function probePeerSocketVerdict(
  socketPath: string,
): Promise<PeerSocketVerdict> {
  return new Promise((resolve) => {
    if (!isLocalIpcPath(socketPath)) {
      resolve('unknown');
      return;
    }
    const socket = net.connect({ path: socketPath });
    let settled = false;
    const settle = (verdict: PeerSocketVerdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve(verdict);
    };
    const deadline = setTimeout(() => settle('unknown'), PROBE_TIMEOUT_MS);
    deadline.unref();
    socket.on('connect', () => settle('alive'));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EAGAIN' || error.code === 'EBUSY') {
        settle('alive');
      } else if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        settle('dead');
      } else {
        settle('unknown');
      }
    });
  });
}

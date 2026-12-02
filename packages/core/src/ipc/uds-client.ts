/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Client side of same-machine peer messaging: dial a peer's socket, write
 * one frame, hang up.
 *
 * There is no connection pooling and no persistent link. A session's
 * socket path is stable for its lifetime, messages are rare, and a
 * short-lived connection means a dead peer surfaces immediately as
 * ECONNREFUSED instead of as a silent write into a broken pipe.
 *
 * 日本語
 * 同一マシン上のピアメッセージングのクライアント側: ピアのソケットに接続し、
 * フレームを 1 つ書いて切断する。
 *
 * コネクションプーリングも永続リンクもない。セッションのソケットパスは生存期間中ずっと
 * 安定しており、メッセージは稀で、短命な接続なら死んだピアは壊れたパイプへの無言の書き込み
 * ではなく、即座に ECONNREFUSED として表面化する。
 */

// 【補足】このファイルの役割: UNIX ドメインソケット（Windows では名前付きパイプ）への送信と生存確認。
// - sendPeerFrame(): 1 フレーム送信。peer-send.ts の sendToPeer() から呼ばれる。
// - sendDeliveryStatus(): 配送受領通知の送信（失敗は握りつぶす）。
//   packages/cli/src/peerMessaging/peer-messaging.ts から呼ばれる。
// - probePeerSocketVerdict(): 接続を試して生死を判定。peer-directory.ts（一覧作成）と
//   uds-inbox.ts（孤児ソケットの掃除）から呼ばれる。
// Node.js の net モジュールはイベント駆動（コールバック）なので、各関数は Promise でラップしている。

import * as net from 'node:net';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { PeerDropReason } from './peer-admission.js';
import {
  buildAuthLine,
  buildDeliveryStatusFrame,
  encodePeerFrame,
  MAX_FRAME_BYTES,
  type PeerDeliveryStatus,
  type PeerFrame,
} from './peer-frames.js';
import { isLocalIpcPath } from './socket-path.js';

const debugLogger = createDebugLogger('PEER_IPC');

/** Give up on a peer that accepts a connection but never drains it. （接続を受け付けたのに読み出さないピアを諦めるまでの時間。） */
export const SEND_TIMEOUT_MS = 5_000;

/**
 * Most concurrent outbound sends allowed.
 *
 * Every send holds a file descriptor until it settles, and receipts are
 * drawn by inbound traffic a same-uid peer controls. Without a ceiling a
 * peer that accepts but never drains (each send then hangs a full
 * timeout) can exhaust this session's fd limit with receipts alone — the
 * outbound mirror of what MAX_PEER_CONNECTIONS stops on the inbound side.
 * Sends over the ceiling are dropped; receipts are best-effort anyway.
 *
 * Must stay above MAX_HELD_MESSAGES: closing a session bursts one expiry
 * receipt per held message all at once, and a ceiling below the burst
 * drops the tail — the senders of the oldest held messages would never
 * learn their message expired.
 *
 * 日本語
 * 同時に許可する送信（外向き）の最大数。
 *
 * 各送信は決着するまでファイルディスクリプタ（fd）を保持し、受領通知は同じ uid のピアが
 * 制御できる受信トラフィックによって発生する。上限がないと、接続を受け付けるだけで読み出さない
 * ピア（各送信がタイムアウトまで丸々ぶら下がる）が、受領通知だけでこのセッションの fd 上限を
 * 使い果たせてしまう。受信側で MAX_PEER_CONNECTIONS が防いでいることの、送信側の鏡像。
 * 上限を超えた送信は破棄する（受領通知はもともとベストエフォート）。
 *
 * MAX_HELD_MESSAGES より大きく保つ必要がある。セッションを閉じると、保留中メッセージ 1 件ごとに
 * 期限切れ受領通知が一斉に送られ、上限がそれより低いと末尾が落ちて、最も古い保留メッセージの
 * 送信者が期限切れを知ることができなくなる。
 */
// 【補足】MAX_HELD_MESSAGES は inbound-gate.ts で 50。
export const MAX_CONCURRENT_SENDS = 64;

/**
 * How long a reachability probe waits for a connection.
 *
 * Discovery probes every registered session concurrently, so this bounds
 * the cost of a `list_agents` call to about one probe however many
 * sessions are registered. A local socket accepts in microseconds; a
 * quarter second is already generous for a machine under load.
 *
 * 日本語
 * 到達可能性プローブが接続を待つ時間。
 *
 * 探索処理は登録済みの全セッションを並行してプローブするので、登録数に関係なく
 * `list_agents` 呼び出しのコストを概ねプローブ 1 回分に抑えられる。ローカルソケットは
 * マイクロ秒で接続を受け付けるので、負荷の高いマシンでも 0.25 秒で十分すぎる。
 */
export const PROBE_TIMEOUT_MS = 250;

// 【補足】現在進行中の送信数と、空き待ちのための Promise。waitForCapacity 指定の送信は
// sendCapacity.ready を await し、どれかの送信が終わると releaseSendSlot() が resolve して起こす。
// Java の Semaphore に近いが、Node.js はシングルスレッドなのでロックは不要。
let inFlightSends = 0;
let sendCapacity: { ready: Promise<void>; release: () => void } | undefined;

function releaseSendSlot(): void {
  inFlightSends -= 1;
  const capacity = sendCapacity;
  sendCapacity = undefined;
  capacity?.release();
}

// 【補足】送信失敗を表す例外。code に errno（'ENOENT' 等）を保持し、呼び出し側が分岐に使う
// （peer-send.ts の describeSendFailure / NEVER_WRITTEN_SEND_CODES）。
// コンストラクタ引数の `readonly code` は TypeScript のパラメータプロパティで、フィールド宣言と代入を兼ねる。
export class PeerSendError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'PeerSendError';
  }
}

export interface SendPeerFrameOptions {
  timeoutMs?: number;
  /** Wait for a local send slot instead of rejecting with EBUSY. （EBUSY で拒否せず、ローカルの送信枠が空くのを待つ。） */
  waitForCapacity?: boolean;
  /**
   * The receiver's inbox token, sent as an auth line ahead of the frame.
   * Omitted when the receiver's record advertises none — an inbox that
   * requires one then drops the connection, which is the documented
   * old-sender/new-receiver break; an inbox that requires none skips the
   * line as unparseable, so leading with it is always safe.
   *
   * 日本語
   * 受信側の受信箱トークン。フレームの前に認証行として送る。受信側のレコードがトークンを
   * 公開していなければ省略する。その場合、トークン必須の受信箱は接続を切る（これは文書化済みの
   * 旧送信側/新受信側の非互換）。トークン不要の受信箱はこの行を解析不能として読み飛ばすので、
   * 先頭に付けるのは常に安全。
   */
  authToken?: string;
}

/**
 * Write one frame to `socketPath`.
 *
 * Resolving means the frame was written and the peer then closed the
 * connection — not that the peer read it, still less that it acted on it.
 * A one-shot write cannot know that; the `delivery_status` control frame
 * is the channel that carries real acknowledgement back.
 *
 * Rejects with a {@link PeerSendError} carrying the underlying errno.
 * Worth telling apart: ENOENT and ECONNREFUSED mean the peer is gone and
 * its address is stale; EAGAIN (POSIX) and EBUSY (Windows named pipes)
 * mean it is alive but its listen backlog is momentarily full, so the same
 * address is worth retrying; ETIMEDOUT means it accepted the connection
 * and then stopped servicing it.
 *
 * 日本語
 * `socketPath` にフレームを 1 つ書き込む。
 *
 * resolve は「フレームを書き、その後ピアが接続を閉じた」ことを意味し、ピアが読んだこと、
 * ましてやそれに基づいて行動したことは意味しない。一発書き込みではそれは分からず、本当の
 * 確認応答を運ぶのは `delivery_status` control フレームの経路である。
 *
 * 失敗時は下位の errno を持つ {@link PeerSendError} で reject する。区別する価値があるのは:
 * ENOENT と ECONNREFUSED はピアがいなくなりアドレスが古いこと、EAGAIN（POSIX）と
 * EBUSY（Windows 名前付きパイプ）は生きているが listen バックログが一時的に満杯なので
 * 同じアドレスで再試行する価値があること、ETIMEDOUT は接続を受け付けた後に処理しなくなったこと。
 */
// 【補足】処理手順:
//   1. waitForCapacity なら同時送信数が上限未満になるまで待つ
//   2. 非ローカルパス・サイズ超過・同時送信数超過なら即 reject
//   3. net.connect で接続し、connect イベントで（認証行 + ）フレームを書いて end()（書き込み側を閉じる）
//   4. 相手が閉じて close イベントが来たら resolve、error イベントか絶対期限超過なら reject
// settled フラグで resolve/reject の二重実行を防ぎ、どの経路でも送信枠を 1 回だけ返す。
export async function sendPeerFrame(
  socketPath: string,
  frame: PeerFrame,
  options: SendPeerFrameOptions = {},
): Promise<void> {
  while (options.waitForCapacity && inFlightSends >= MAX_CONCURRENT_SENDS) {
    if (!sendCapacity) {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      sendCapacity = { ready, release };
    }
    await sendCapacity.ready;
  }
  const timeoutMs = options.timeoutMs ?? SEND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    if (!isLocalIpcPath(socketPath)) {
      reject(
        new PeerSendError(
          `Refusing to connect to a non-local IPC path: ${socketPath}`,
          undefined,
        ),
      );
      return;
    }

    // The receiver drops the connection on an over-long line, which would
    // surface here as a bare ECONNRESET. Fail on this side instead, where
    // the message can name the real problem.
    // 受信側は長すぎる行で接続を切り、こちらでは素の ECONNRESET として現れてしまう。
    // そうなる前に、本当の問題を名指しできるこちら側で失敗させる。
    const encoded = encodePeerFrame(frame);
    if (encoded.length - 1 > MAX_FRAME_BYTES) {
      reject(
        new PeerSendError(
          `Frame is ${encoded.length - 1} characters, over the ${MAX_FRAME_BYTES} limit a peer will accept`,
          'EMSGSIZE',
        ),
      );
      return;
    }

    if (inFlightSends >= MAX_CONCURRENT_SENDS) {
      reject(
        new PeerSendError(
          `Already sending ${inFlightSends} peer frames; not opening another connection`,
          'EBUSY',
        ),
      );
      return;
    }

    const socket = net.connect({ path: socketPath });
    inFlightSends += 1;
    let settled = false;

    const fail = (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      releaseSendSlot();
      socket.destroy();
      reject(new PeerSendError(error.message, error.code));
    };

    // An absolute deadline, not socket.setTimeout: that is an *idle* timer
    // that any incoming byte resets, so a peer dribbling one byte at a
    // time would hold the connection (and its fd) open forever.
    // socket.setTimeout ではなく絶対期限を使う。前者は「無通信」タイマーで、受信バイトが
    // あるたびにリセットされるため、1 バイトずつ小出しにするピアが接続（と fd）を永遠に保持できてしまう。
    const deadline = setTimeout(() => {
      fail(
        Object.assign(new Error(`Timed out sending to ${socketPath}`), {
          code: 'ETIMEDOUT',
        }),
      );
    }, timeoutMs);
    socket.on('error', fail);
    socket.on('connect', () => {
      // The auth line rides in the same write as the frame: the receiver
      // reads lines in order, and a separate write would only open a
      // window for a partial flush to strand the frame unauthenticated.
      // 認証行はフレームと同じ 1 回の書き込みに載せる。受信側は行を順番に読むので、書き込みを
      // 分けても、部分的なフラッシュでフレームが未認証のまま取り残される隙を作るだけ。
      socket.end(
        options.authToken !== undefined
          ? buildAuthLine(options.authToken) + encoded
          : encoded,
      );
    });
    socket.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      releaseSendSlot();
      debugLogger.debug(`sent ${frame.type} frame to ${socketPath}`);
      resolve();
    });
  });
}

/**
 * Best-effort delivery receipt.
 *
 * Failures are logged and swallowed: a receipt is a courtesy to the
 * sender, and a peer that has since exited must not turn into an error on
 * the receiving side, which did nothing wrong.
 *
 * 日本語
 * ベストエフォートの配送受領通知。
 *
 * 失敗はログに記録して握りつぶす。受領通知は送信側への厚意であり、その後終了したピアが
 * 何も悪いことをしていない受信側でエラーになってはならない。
 */
export async function sendDeliveryStatus(
  socketPath: string,
  fields: {
    status: PeerDeliveryStatus;
    origMsgId: string;
    from?: string;
    dropReason?: PeerDropReason;
    droppedMsgIds?: string[];
  },
  authToken?: string,
  options?: Pick<SendPeerFrameOptions, 'waitForCapacity'>,
): Promise<void> {
  try {
    await sendPeerFrame(socketPath, buildDeliveryStatusFrame(fields), {
      ...options,
      ...(authToken !== undefined ? { authToken } : {}),
    });
  } catch (error) {
    debugLogger.debug(
      `delivery-status (${fields.status}) to ${socketPath} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * What a probe of `socketPath` established.
 *
 * `unknown` is the load-bearing member. A probe that timed out, or that this
 * process was not permitted to make, has established nothing at all — and a
 * caller that deletes on the verdict must not spend "could not tell" as proof
 * of death. Only `dead` is a definitive negative: the dial reached the path
 * and nothing was there.
 *
 * 日本語
 * `socketPath` のプローブで確定したこと。
 *
 * 要となるのは `unknown`。タイムアウトしたプローブや、このプロセスに許可されなかった
 * プローブは何も確定しておらず、判定結果に基づいて削除する呼び出し側は「分からなかった」を
 * 死亡の証拠として扱ってはならない。確定的な否定は `dead` だけで、接続がパスに到達し、
 * そこに何もいなかったことを意味する。
 */
export type PeerSocketVerdict = 'alive' | 'dead' | 'unknown';

/**
 * Dial `socketPath` and report what that established.
 *
 * `alive` means a listener answered, or the dial hit a full listen backlog
 * (EAGAIN on POSIX, EBUSY on Windows named pipes) — a busy session, not a
 * dead one. `dead` means the path was reached and nothing held it: no file
 * (ENOENT), or a socket inode a crashed process left behind (ECONNREFUSED).
 * A stale inode still stats fine, so only a dial can tell those apart, which
 * is the point of probing at all.
 *
 * Everything else is `unknown`: the 250 ms deadline (a slow peer and a
 * stalled prober are indistinguishable from here), local descriptor
 * exhaustion (EMFILE, and ENFILE which a neighbouring process can cause
 * while this one is healthy), permission errors, and any errno not
 * enumerated above.
 *
 * 日本語
 * `socketPath` に接続を試み、それで確定したことを報告する。
 *
 * `alive` はリスナーが応答した、または満杯の listen バックログに当たった（POSIX の EAGAIN、
 * Windows 名前付きパイプの EBUSY）ことを意味する。混雑しているだけで死んではいない。
 * `dead` はパスに到達したが誰も保持していなかったこと: ファイルが無い（ENOENT）か、
 * クラッシュしたプロセスが残したソケット inode（ECONNREFUSED）。古い inode でも stat は
 * 成功するので、両者を区別できるのは接続試行だけであり、それがプローブする理由そのもの。
 *
 * それ以外はすべて `unknown`: 250 ms の期限切れ（遅いピアと停滞したプローブ側はここからは
 * 区別できない）、ローカルのディスクリプタ枯渇（EMFILE、およびこのプロセスが健全でも近隣
 * プロセスが起こしうる ENFILE）、権限エラー、上に列挙していないすべての errno。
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
    // An absolute deadline rather than socket.setTimeout, for the same
    // reason sendPeerFrame uses one: an idle timer is reset by any byte.
    // sendPeerFrame と同じ理由で socket.setTimeout ではなく絶対期限を使う（無通信タイマーは任意の
    // バイトでリセットされる）。unref() はこのタイマーだけが残ってもプロセス終了を妨げないようにする。
    const deadline = setTimeout(() => settle('unknown'), PROBE_TIMEOUT_MS);
    deadline.unref();
    socket.on('connect', () => settle('alive'));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      const code = error.code;
      if (code === 'EAGAIN' || code === 'EBUSY') {
        settle('alive');
        return;
      }
      if (code === 'ENOENT' || code === 'ECONNREFUSED') {
        settle('dead');
        return;
      }
      settle('unknown');
    });
  });
}

/**
 * True when something is listening on `socketPath`.
 *
 * Only a definitive `alive` reads as true, so an inconclusive probe is not
 * reachable — which is what a read-only listing wants. Callers that DELETE
 * on the answer must use {@link probePeerSocketVerdict} and require `dead`:
 * this collapse maps `unknown` and `dead` onto the same `false`, and acting
 * destructively on that would treat "could not tell" as "provably gone".
 *
 * Kept for callers outside this package; nothing in this repository uses
 * it. The read-only listing it was written for moved to the verdict so
 * its own tests could tell `unknown` from `dead`, and this wrapper's
 * suite in `uds-client.test.ts` is now what pins the collapse.
 *
 * 日本語
 * `socketPath` で何かが待ち受けていれば true。
 *
 * 確定的な `alive` だけを true とするので、決め手のないプローブは到達不能扱いになる。これは
 * 読み取り専用の一覧表示が望む挙動。答えに基づいて「削除」する呼び出し側は
 * {@link probePeerSocketVerdict} を使い、`dead` を要求しなければならない。この関数は
 * `unknown` と `dead` を同じ `false` に潰すので、それで破壊的操作をすると「分からなかった」を
 * 「確実に消えた」と扱うことになる。
 *
 * このパッケージ外の呼び出し側のために残している（このリポジトリ内では未使用）。もともと
 * 想定していた読み取り専用の一覧表示は、そのテストが `unknown` と `dead` を区別できるよう
 * 判定版に移行した。今はこのラッパーの `uds-client.test.ts` 内のテスト群が、この潰し方を固定している。
 */
export function probePeerSocket(socketPath: string): Promise<boolean> {
  return probePeerSocketVerdict(socketPath).then(
    (verdict) => verdict === 'alive',
  );
}

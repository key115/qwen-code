/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Outbound side of the peer transport.
 *
 * One connection per message: connect, write a single NDJSON line, half-close,
 * and resolve only once the socket closes. Resolving on `close` rather than on
 * `write` is what lets `SendMessage` report a real `ENOENT`/`ECONNREFUSED`
 * instead of an optimistic success.
 *
 * 日本語
 * ピア間通信（transport）の送信側。
 *
 * 1 メッセージにつき 1 接続: 接続し、NDJSON（改行区切り JSON）を 1 行書き、ハーフクローズ
 * （送信側だけ閉じる）して、ソケットが閉じたときに初めて resolve する。`write` ではなく
 * `close` で resolve するからこそ、`SendMessage` は楽観的な成功ではなく、実際の
 * `ENOENT`（ソケットが無い）や `ECONNREFUSED`（接続拒否）を報告できる。
 */

// 【補足】このファイルの役割:
// - sendCrossSessionMessage: 他セッションへユーザーメッセージを送る（agents/teams/agent-team-tools.ts の
//   SendMessage ツールから呼ばれる）。
// - registerOutstandingSend / admitReceiptForOutstandingSend: 送信済みメッセージを記録し、
//   後で相手から届く受領通知（receipt: delivered/held/denied など）と突き合わせる
//   （突き合わせは uds-server.ts の受信処理が行う）。
// - sendControlFrame: 受領通知などの制御フレームを送る（uds-server.ts から呼ばれる）。
// 【補足】UDS = Unix Domain Socket。同一マシン内のプロセス間通信（IPC）用のソケットで、
// TCP ポートではなくファイルパスで接続先を指定する。Windows では名前付きパイプが使われる。

import * as net from 'node:net';
import { randomUUID } from 'node:crypto';
import { ENV_MESSAGING_SELF_TOKEN } from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';
import { boundMessagingSocket } from './bound-socket.js';
import {
  getCustomContextFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import {
  buildCrossSessionEnvelope,
  type PeerModeClass,
} from './cross-session-envelope.js';
import type { PeerMessageStatus } from './inbound-policy.js';
import {
  hopIdForAddress,
  isLocalIpcPath,
  toUdsAddress,
} from './peer-address.js';
import type { PeerFileRef } from './peer-files.js';

/** Abandon a send that has not closed within this long. （この時間内に閉じなかった送信は諦める） */
const SEND_TIMEOUT_MS = 5_000;

/**
 * macOS drops buffered bytes if a Unix socket is half-closed immediately after
 * writing, so the FIN is delayed. Other platforms end straight away.
 *
 * 日本語
 * macOS では、書き込み直後に Unix ソケットをハーフクローズするとバッファ済みのバイトが
 * 捨てられることがあるので、FIN（終了通知）を遅らせる。他のプラットフォームではすぐに閉じる。
 */
const MACOS_HALF_CLOSE_DELAY_MS = 150;

/** Sends remembered for receipt matching. （受領通知との突き合わせのために記憶しておく送信の数） */
const OUTSTANDING_SEND_CAPACITY = 200;

// 【補足】受領通知を待っている送信 1 件の記録。
export interface OutstandingSend {
  msgId: string;
  to: string;
  /** Identity of the turn that sent the message, used when its receipt wakes us. （メッセージを送ったターンの識別情報。受領通知でこちらが起こされたときに使う） */
  customContext?: Readonly<Record<string, string>>;
  /** Session that owns the send, so its receipt wakes the right session. （送信の持ち主セッション。受領通知が正しいセッションを起こすため） */
  sessionId?: string;
}

// 【補足】outstandingSends: 受領通知をまだ受け取っていない送信（最大 200 件、古いものから捨てる）。
// heldSends: 相手側で「保留（held）」と通知された送信。後で delivered/denied が来る可能性があるので別に保持する。
const outstandingSends: OutstandingSend[] = [];
const heldSends: OutstandingSend[] = [];

/**
 * This session's own reply address, or undefined when it never bound.
 *
 * Derived from {@link boundMessagingSocket} rather than `ENV_MESSAGING_SOCKET`:
 * that variable is inherited, so a child that never bound would sign its
 * messages with its parent's address — which the receiving parent then drops as
 * a self-echo, and which sends a third party's reply to the parent instead of to
 * the child. No address at all is the honest answer for a process no reply can
 * reach.
 *
 * 日本語
 * このセッション自身の返信先アドレス。bind していなければ undefined。
 *
 * `ENV_MESSAGING_SOCKET` ではなく {@link boundMessagingSocket} から導出する。その環境変数は
 * 子プロセスに継承されるので、bind しなかった子プロセスが親のアドレスでメッセージに署名して
 * しまう。すると受け取った親はそれを自分のエコーとして捨て、第三者からの返信は子ではなく
 * 親に届いてしまう。返信が届かないプロセスにとっては「アドレス無し」が正直な答えである。
 */
function ownReplyAddress(): string | undefined {
  const socket = boundMessagingSocket();
  return socket ? toUdsAddress(socket) : undefined;
}

/** The inherited descendant token, if this process has one. （このプロセスが継承した「子孫トークン」。持っていれば返す） */
// 【補足】【推測】親セッションが起動した子孫プロセスであることを示すトークン。受信側
// （uds-server.ts / inbound-policy.ts）が、自分の子孫からのメッセージを見分ける材料に使う。
export function ownSelfToken(): string | undefined {
  const value = process.env[ENV_MESSAGING_SELF_TOKEN];
  return value && value.length > 0 ? value : undefined;
}

/** Records a send so a later receipt can be attributed to it. （送信を記録し、後で届く受領通知をそれに対応付けられるようにする） */
// 【補足】customContext は snapshotCustomContext でコピーしてから保存する（呼び出し元が後で
// 変更しても影響を受けないように）。容量 200 件を超えたら最も古いもの（shift）を捨てる。
export function registerOutstandingSend(
  msgId: string,
  to: string,
  customContext?: Readonly<Record<string, string>>,
  sessionId?: string,
): void {
  outstandingSends.push({
    msgId,
    to,
    ...(customContext !== undefined
      ? { customContext: snapshotCustomContext(customContext) }
      : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  });
  if (outstandingSends.length > OUTSTANDING_SEND_CAPACITY) {
    outstandingSends.shift();
  }
}

/** What a receipt was matched to, or undefined when nothing remembered it. （受領通知が対応付けられた送信。記録が無ければ undefined） */
export interface AdmittedReceipt {
  /** The peer the original message was sent to. （元のメッセージの送信先ピア） */
  to: string;
  /**
   * Whether this session was previously told the message was held.
   *
   * Keyed on the `held` receipt actually arriving, not on what the receiver
   * did: a receipt that never reached us leaves the record in the outstanding
   * list, so a later status is treated as a first and only answer. That keeps
   * any follow-up notification tied to an instruction this session was really
   * given.
   *
   * 日本語
   * このセッションが以前に「メッセージは保留された」と知らされていたかどうか。
   *
   * 受信側が実際に何をしたかではなく、`held` の受領通知が実際にこちらに届いたかで決まる。
   * こちらに届かなかった受領通知は記録を outstanding リストに残すので、後から来た状態は
   * 最初で唯一の回答として扱われる。こうすることで、後続の通知を、このセッションが本当に
   * 受け取った指示（「保留された」）に結び付けておける。
   */
  wasHeld: boolean;
  /** Identity captured when the send was issued. （送信時に取得した識別情報） */
  customContext?: Readonly<Record<string, string>>;
  /** Session that owns the send. （送信の持ち主セッション） */
  sessionId?: string;
}

/**
 * Matches a receipt to a remembered send, returning the peer it was sent to.
 *
 * A `held` receipt keeps the record alive in a side list, because a held
 * message can still be followed by `delivered` or `denied` once a human acts.
 *
 * 日本語
 * 受領通知を記憶している送信と突き合わせ、送信先ピアを返す。
 *
 * `held` の受領通知を受けた場合は記録を別リストで生かしておく。保留されたメッセージは、
 * 人間が操作した後に `delivered`（配信）や `denied`（拒否）が続く可能性があるため。
 * 【補足】状態遷移:
 *   1. outstandingSends にあれば取り出す。status が held なら heldSends に移す。wasHeld=false。
 *   2. heldSends にあり、今回の status が held 以外なら取り出す。wasHeld=true。
 *   3. どちらにも無ければ undefined（偽造や期限切れの受領通知は無視される）。
 * uds-server.ts の受領通知処理から呼ばれる。
 */
export function admitReceiptForOutstandingSend(
  msgId: string,
  status: PeerMessageStatus,
): AdmittedReceipt | undefined {
  const index = outstandingSends.findIndex((entry) => entry.msgId === msgId);
  if (index !== -1) {
    const [record] = outstandingSends.splice(index, 1);
    if (record && status === 'held') {
      heldSends.push(record);
      if (heldSends.length > OUTSTANDING_SEND_CAPACITY) heldSends.shift();
    }
    return record
      ? {
          to: record.to,
          wasHeld: false,
          ...(record.customContext !== undefined
            ? { customContext: record.customContext }
            : {}),
          ...(record.sessionId !== undefined
            ? { sessionId: record.sessionId }
            : {}),
        }
      : undefined;
  }

  const heldIndex = heldSends.findIndex((entry) => entry.msgId === msgId);
  if (heldIndex !== -1 && status !== 'held') {
    const record = heldSends.splice(heldIndex, 1)[0];
    return record
      ? {
          to: record.to,
          wasHeld: true,
          ...(record.customContext !== undefined
            ? { customContext: record.customContext }
            : {}),
          ...(record.sessionId !== undefined
            ? { sessionId: record.sessionId }
            : {}),
        }
      : undefined;
  }
  return undefined;
}

/**
 * Writes one NDJSON line to a peer socket.
 *
 * `timeoutMs` exists for shutdown settlement, which has a budget far below the
 * default: a socket left waiting the full five seconds would keep a handle open
 * past the point the caller abandoned it.
 *
 * 日本語
 * ピアのソケットに NDJSON を 1 行書き込む。
 *
 * `timeoutMs` は終了時の後処理（shutdown settlement）のためにある。そこでは既定値よりずっと
 * 短い時間予算しか無く、ソケットが 5 秒まるまる待たされると、呼び出し側が諦めた後も
 * ハンドルが開いたままになってしまう。
 * 【補足】手順:
 *   1. ローカル IPC パスでなければ即 reject（任意の接続先への接続を防ぐ）。
 *   2. 接続できたら JSON + 改行を書き、ハーフクローズ（macOS は 150ms 遅らせる）。
 *   3. 相手が閉じて 'close' が来たら resolve。エラーやタイムアウトなら reject。
 * failed フラグで、エラー後の 'close' イベントで resolve してしまうのを防いでいる。
 */
export function writeJsonLine(
  socketPath: string,
  payload: unknown,
  timeoutMs: number = SEND_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!isLocalIpcPath(socketPath)) {
      reject(new Error(`Refusing to connect to non-local IPC path: ${socketPath}`));
      return;
    }

    const socket = net.connect({ path: socketPath });
    let failed = false;

    socket.setTimeout(timeoutMs, () => {
      failed = true;
      socket.destroy();
      reject(new Error(`Timed out sending to ${socketPath}`));
    });
    socket.on('error', (error) => {
      failed = true;
      reject(error);
    });
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
      if (process.platform === 'darwin') {
        setTimeout(() => {
          if (!socket.destroyed) socket.end();
        }, MACOS_HALF_CLOSE_DELAY_MS);
      } else {
        socket.end();
      }
    });
    socket.on('close', () => {
      if (!failed) resolve();
    });
  });
}

// 【補足】sendCrossSessionMessage の引数。socketPath=宛先ソケット、text=本文、
// senderName=自分の表示名、fromMode=送信元の権限モード分類、files=添付ファイル参照。
export interface SendCrossSessionMessageParams {
  socketPath: string;
  text: string;
  senderName?: string;
  fromMode?: PeerModeClass;
  files?: readonly PeerFileRef[];
  sessionId?: string;
}

/**
 * Delivers a cross-session message.
 *
 * Rejects with the underlying socket error, which the caller maps to a
 * user-facing hint.
 *
 * 日本語
 * セッション間メッセージを届ける。
 *
 * 失敗時は元のソケットエラーで reject し、呼び出し側（agent-team-tools.ts）がそれを
 * ユーザー向けのヒントに変換する。
 * 【補足】処理の流れ:
 *   1. 本文を受信側のモデルが読むエンベロープ（cross-session-envelope.ts）で包む。
 *   2. メッセージ ID（UUID）を採番し、返信先アドレスがあれば受領通知待ちとして記録する。
 *   3. `type: 'user'` のフレームとして 1 行 JSON を送る。priority 'next' は受信側で
 *      次のターンとして処理させる指定。
 *   4. 戻り値の msgId は呼び出し側が受領通知との照合やログに使う。
 */
export async function sendCrossSessionMessage(
  params: SendCrossSessionMessageParams,
): Promise<{ msgId: string }> {
  const myAddress = ownReplyAddress();
  const envelope = buildCrossSessionEnvelope({
    ...(myAddress !== undefined && { from: myAddress }),
    ...(params.senderName !== undefined && { fromName: params.senderName }),
    ...(params.fromMode !== undefined && { fromMode: params.fromMode }),
    // Exactly one hop, always. Nothing in this process relays a peer message on
    // its own: a forward is a model deciding to send, which is indistinguishable
    // at this layer from a reply — so carrying an inbound chain onto an outgoing
    // message would make B's answer to A look, to A, like a loop and be dropped.
    // The chain therefore records who sent *this* message, and the guard on the
    // receiving side is there for chains built by something that does relay.
    //
    // 日本語
    // ホップは常にちょうど 1 つ。このプロセスの中で、ピアメッセージを自動で中継するものは無い。
    // 転送はモデルが送信を決めることであり、この層では返信と区別できない。そのため受信した
    // チェーンを送信メッセージに引き継ぐと、B から A への返答が A からはループに見えて捨てられて
    // しまう。だからチェーンには *このメッセージ* の送信者だけを記録する。受信側のガードは、
    // 実際に中継を行う何かが作ったチェーンのために存在する。
    ...(myAddress !== undefined && {
      hopChain: [hopIdForAddress(myAddress)],
    }),
    body: params.text,
  });

  const msgId = randomUUID();
  const selfToken = ownSelfToken();
  // A receipt is delivered to the address on the envelope, so a send that
  // carries none can never be answered. Remembering it would only age a real
  // record out of the ledger.
  // （受領通知はエンベロープのアドレス宛てに届くので、アドレスを持たない送信には決して
  // 返事が来ない。それを記憶しても、本物の記録を台帳から押し出すだけになる）
  if (myAddress !== undefined) {
    registerOutstandingSend(
      msgId,
      toUdsAddress(params.socketPath),
      getCustomContextFromContext(),
      params.sessionId,
    );
  }

  await writeJsonLine(params.socketPath, {
    type: 'user',
    msg_id: msgId,
    message: { role: 'user', content: envelope },
    priority: 'next',
    ...(myAddress !== undefined && { from: myAddress }),
    ...(selfToken !== undefined && { self_token: selfToken }),
    ...(params.files?.length && { file_attachments: params.files }),
  });

  return { msgId };
}

// 【補足】受領通知（メッセージの状態通知）の制御フレーム。受信側が送信元に
// 「delivered / held / denied ...」などを知らせるために送る。orig_msg_id が元メッセージの ID。
export interface PeerStatusControlFrame {
  type: 'control';
  action: 'peer_message_status';
  status: PeerMessageStatus;
  from: string;
  orig_msg_id?: string;
}

/** Sends a control frame, swallowing transport errors. （制御フレームを送る。通信エラーは握りつぶす） */
// 【補足】受領通知は「届けばよい」ベストエフォートなので、相手がすでに終了していても
// 例外を上げずデバッグログだけ残す。uds-server.ts から呼ばれる。
export async function sendControlFrame(
  socketPath: string,
  frame: PeerStatusControlFrame,
  timeoutMs?: number,
): Promise<void> {
  try {
    await writeJsonLine(socketPath, frame, timeoutMs);
  } catch (error) {
    runLogger.debug(`[uds-client] Control frame to ${socketPath} failed: ${error}`);
  }
}

/** @internal Test helper — clears the send ledgers. （テスト用ヘルパー: 送信台帳を空にする） */
export function _resetOutstandingSendsForTest(): void {
  outstandingSends.length = 0;
  heldSends.length = 0;
}
